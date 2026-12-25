import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("..", import.meta.url));
const id = "handoff-test";
const provider = "handoff-test-provider";
const timestamp = Date.now();
const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const text = value => [{ type: "text", text: value }];

async function start(t, { calls = 0, veto = false, args = [], reply }) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  const sessions = join(cwd, "sessions");
  await Promise.all([mkdir(agent), mkdir(sessions)]);

  const payloads = [];
  const server = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const payload = JSON.parse(input);
    payloads.push(payload);
    const delta = reply(payloads.length);
    if (delta.error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: delta.error, type: "invalid_request_error" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const common = { id: `response-${payloads.length}`, model: id, object: "chat.completion.chunk", created: 1 };
    res.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.closeAllConnections());
  t.after(() => server.close());
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { [provider]: {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "local-only",
    models: [{ id, name: id, contextWindow: 2_000_000, maxTokens: 4096 }],
  } } }));
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" };
  execFileSync("pi", ["install", project], { cwd, env, timeout: 5000 });
  const listed = execFileSync("pi", ["list"], { cwd, env, encoding: "utf8", timeout: 5000 });
  assert.ok(listed.includes(project.replace(/\/$/, "")), listed);
  if (veto) {
    const path = join(cwd, "veto.ts");
    await writeFile(path, 'export default pi => pi.on("session_before_switch", () => ({ cancel: true }));');
    args = [...args, "-e", path];
  }
  let parent;
  if (calls) {
    const sessionId = randomUUID();
    parent = join(sessions, `seed_${sessionId}.jsonl`);
    const entries = [{ type: "session", version: 3, id: sessionId, timestamp: new Date(timestamp).toISOString(), cwd }];
    let leaf = null;
    for (let i = 0; i < calls; i++) {
      for (const message of [
        { role: "user", content: text("Earlier request"), timestamp },
        { role: "assistant", content: text("Earlier answer"), api: "openai-completions", provider, model: id, usage, stopReason: "stop", timestamp },
      ]) {
        const entryId = (entries.length + 1).toString(16).padStart(8, "0");
        entries.push({ type: "message", id: entryId, parentId: leaf, timestamp: entries[0].timestamp, message });
        leaf = entryId;
      }
    }
    await writeFile(parent, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    args = [...args, "--session", parent];
  }
  const child = spawn("pi", ["--mode", "rpc", "--offline", "--no-mcp", "--no-approve", "--session-dir", sessions,
    "--model", `${provider}/${id}`, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  const events = [];
  let wake;
  createInterface({ input: child.stdout }).on("line", line => {
    try { events.push(JSON.parse(line)); } catch { errors += `Unexpected stdout: ${line}\n`; }
    wake?.();
  });
  child.once("exit", () => wake?.());
  async function until(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (child.exitCode !== null || Date.now() >= deadline) {
        const recent = events.slice(-12).map(event => JSON.stringify(event).slice(0, 500)).join("\n");
        assert.fail(`Pi did not reach the expected RPC state (exit: ${child.exitCode}):\n${recent}\n${errors}`);
      }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, deadline - Date.now());
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined;
    }
  }
  async function rpc(type, data = {}) {
    const requestId = randomUUID();
    child.stdin.write(JSON.stringify({ id: requestId, type, ...data }) + "\n");
    await until(() => events.some(event => event.type === "response" && event.id === requestId));
    const event = events.find(event => event.type === "response" && event.id === requestId);
    assert.equal(event.success, true, event.error);
    return event.data;
  }
  return { cwd, sessions, parent, payloads, events, rpc, until };
}

async function sessionLogs(dir) {
  const files = await readdir(dir);
  return Promise.all(files.filter(file => file.endsWith(".jsonl")).map(async file => ({
    file: join(dir, file),
    entries: (await readFile(join(dir, file), "utf8")).trimEnd().split("\n").map(line => JSON.parse(line)),
  })));
}

test("78th model step finishes its tools before the replacement request", { timeout: 12000 }, async t => {
  const result = await start(t, { calls: 77, reply: n => n === 1 ? { tool_calls: [{
    index: 0, id: "call_read", type: "function", function: { name: "read", arguments: '{"path":"input.txt"}' },
  }] } : { content: "Replacement response" } });
  const userText = "Inspect the local fixture";
  const toolText = "private fixture content";
  await writeFile(join(result.cwd, "input.txt"), toolText);
  await result.rpc("prompt", { message: userText });
  await result.until(() => result.events.filter(event => event.type === "agent_settled").length >= 2);
  assert.equal(result.payloads.length, 2);
  const [replacement] = (await sessionLogs(result.sessions)).filter(log => log.file !== result.parent);
  assert.equal(replacement.entries[0].parentSession, result.parent);
  const parent = (await sessionLogs(result.sessions)).find(log => log.file === result.parent);
  assert.ok(parent.entries.some(entry => entry.message?.role === "toolResult" && entry.message?.content?.some(block => block.text?.includes(toolText))));
  const checkpoint = await readFile(join(result.cwd, "HANDOFF.md"), "utf8");
  assert.ok(checkpoint.includes(result.parent));
  assert.ok(!checkpoint.includes(toolText) && !checkpoint.includes(userText));
  const continuation = JSON.stringify(result.payloads[1]);
  assert.match(continuation, /Pi 自动续接/);
  assert.ok(continuation.includes(result.parent));
  assert.ok(!continuation.includes(toolText) && !continuation.includes(userText));
});

test("oversized first prompt is persisted but not sent; manual index is untouched", { timeout: 12000 }, async t => {
  const result = await start(t, { reply: () => ({ content: "Replacement response" }) });
  const checkpoint = join(result.cwd, "HANDOFF.md");
  await writeFile(checkpoint, "manual notes\n");
  const longPrompt = "long ".repeat(150_000);
  await result.rpc("prompt", { message: longPrompt });
  await result.until(() => result.events.filter(event => event.type === "agent_settled").length >= 2);
  assert.equal(result.payloads.length, 1);
  assert.ok(!JSON.stringify(result.payloads[0]).includes("long ".repeat(100)));
  const logs = await sessionLogs(result.sessions);
  assert.equal(logs.length, 2);
  const previous = logs.find(log => !log.entries[0].parentSession);
  assert.ok(previous.entries.some(entry => entry.message?.content?.[0]?.text === longPrompt));
  assert.equal(await readFile(checkpoint, "utf8"), "manual notes\n");
});

test("explicit service limit switches once, even if the replacement is also denied", { timeout: 12000 }, async t => {
  const result = await start(t, { reply: () => ({ error: "本会话累计调用已达 100 次上限" }) });
  await result.rpc("prompt", { message: "Continue the work" });
  await result.until(() => result.events.filter(event => event.type === "agent_settled").length >= 2);
  await result.rpc("get_state");
  assert.equal(result.payloads.length, 2);
  const logs = await sessionLogs(result.sessions);
  assert.equal(logs.length, 2);
  assert.ok(logs.some(log => log.entries[0].parentSession));
});

test("veto stops switching and no automatic resume request is sent", { timeout: 12000 }, async t => {
  const result = await start(t, { calls: 78, veto: true, reply: () => ({ content: "Human follow-up" }) });
  await result.rpc("prompt", { message: "Trigger cancelled handoff" });
  await result.until(() => result.events.some(event => event.type === "extension_ui_request" && event.method === "notify" && event.message.includes("切换被取消")));
  assert.equal(result.payloads.length, 0);
  assert.deepEqual((await sessionLogs(result.sessions)).map(log => log.file), [result.parent]);
  await result.rpc("prompt", { message: "New human input" });
  await result.until(() => result.events.filter(event => event.type === "agent_settled").length >= 2);
  assert.equal(result.payloads.length, 1);
  assert.match(JSON.stringify(result.payloads[0]), /New human input/);
});

test("ephemeral RPC leaves requests and filesystem alone", { timeout: 12000 }, async t => {
  const result = await start(t, { args: ["--no-session"], reply: () => ({ content: "Normal response" }) });
  const prompt = "long ".repeat(150_000);
  await result.rpc("prompt", { message: prompt });
  await result.until(() => result.events.some(event => event.type === "agent_settled"));
  assert.equal(result.payloads.length, 1);
  assert.ok(JSON.stringify(result.payloads[0]).includes("long ".repeat(100)));
  assert.deepEqual(await sessionLogs(result.sessions), []);
  await assert.rejects(readFile(join(result.cwd, "HANDOFF.md")), { code: "ENOENT" });
});

test("ordinary HTTP 400 does not trigger handoff", { timeout: 12000 }, async t => {
  const result = await start(t, { reply: () => ({ error: "Ordinary invalid request" }) });
  await result.rpc("prompt", { message: "Request rejected" });
  await result.until(() => result.events.some(event => event.type === "agent_settled"));
  await result.rpc("get_state");
  assert.equal(result.payloads.length, 1);
  assert.equal((await sessionLogs(result.sessions)).length, 1);
  await assert.rejects(readFile(join(result.cwd, "HANDOFF.md")), { code: "ENOENT" });
});

test("disabled read defers handoff and blocks only at the hard ceiling", { timeout: 12000 }, async t => {
  const result = await start(t, { calls: 78, args: ["--exclude-tools", "read"], reply: () => ({ content: "Normal response" }) });
  await result.rpc("prompt", { message: "Read is unavailable" });
  await result.until(() => result.events.some(event => event.type === "agent_settled"));
  assert.equal(result.payloads.length, 1);
  await result.rpc("prompt", { message: "long ".repeat(250_000) });
  await result.until(() => result.events.filter(event => event.type === "agent_settled").length >= 2);
  assert.equal(result.payloads.length, 1);
  assert.deepEqual((await sessionLogs(result.sessions)).map(log => log.file), [result.parent]);
  await assert.rejects(readFile(join(result.cwd, "HANDOFF.md")), { code: "ENOENT" });
});
