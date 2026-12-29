#!/usr/bin/env node
// Autonomous e2e of the chat mod (hooks/chat-mod.mjs) against the real relay and a local Telegram API
// stub. No phone, no bot, no Claude Code: the test is the engine — a stub `$` (http, fs, store, env,
// clock, prompt, ui) and the events (session.start/end, turn.start/step/complete, command.run) — and
// the human (getUpdates updates).
// Proves: who chats by default (terminal yes; -p / SDK no; MYNA_CHAT overrides), the
// bird nickname (egret for example-app, MYNA_CHAT_NICK wins); a phone message becomes a prompt only
// while the session is idle, one at a time; a phone turn and a terminal turn are reported with the
// right origin, tool calls slimmed, subagent steps left out; a turn nobody typed (a background
// notification, a Monitor event, another session's message, another plugin's prompt) shows a short
// label instead of 🖥 + its text, by prompt.submit's origin or else the engine's framing; messages that piled up during a turn go in
// as ONE prompt; "!command" from the phone runs the slash command (its text back as the answer; a prompt
// command's turn counted as the phone's; an unknown one is plain text; /myna:nick from the phone;
// !usage / ！cost answered from $.session.usage(); another built-in run bare refused; no text and no turn → said so);
// /myna:nick and /myna:chat off|on; a
// relay restart (tokens gone) re-registers by itself; a resume keeps the renamed nick; a /clear
// registers the new session; no relay / no secret just shows in the status line; a phone message that starts
// no turn within 60 s, and a permission dialog still open after a hook's "allow", are said on the phone once;
// a turn an API error ended says so.
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { register, birdFor, slimInput, turnSource, replyLine, STUCK_SENT, STUCK_ALLOWED, TURN_ERROR } from "../hooks/chat-mod.mjs";

const relayPath = fileURLToPath(new URL("../src/relay.mjs", import.meta.url));
let failed = 0;
const ok = (c, m) => { console.log(`${c ? "✅" : "❌"} ${m}`); if (!c) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const watchdog = setTimeout(() => { console.error("❌ TIMEOUT — smoke did not finish in 180s"); process.exit(1); }, 180000);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myna-chatmod-test-"));
const until = async (fn, ms = 5000) => { for (let t = 0; t < ms; t += 50) { const v = await fn(); if (v) return v; await sleep(50); } return fn(); };
// the mod reads the time from Date.now(): skip(ms) moves it on in this process (the relay is another process)
const realNow = Date.now; let skew = 0;
Date.now = () => realNow() + skew;
const skip = (ms) => { skew += ms; };
// God mode's files, all in the temp dir: the relay and the scripts the mod runs never read or write ~/.myna's
const REPO = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const GOD_ENV = { MYNA_ENV: path.join(tmp, "no-such-env"), MYNA_GODMODE_FILE: path.join(tmp, "godmode"), MYNA_GODMODE_UNSENT_FILE: path.join(tmp, "godmode-unsent.jsonl"), MYNA_GODMODE_SESSIONS_DIR: path.join(tmp, "godmode-sessions"), MYNA_AUTOPILOT_FILE: path.join(tmp, "autopilot") };

// --- Telegram API stub -------------------------------------------------------------------------
const calls = [];
let updates = [], nextUpdateId = 1, mid = 100, nextTopic = 900;
const stub = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body || "{}");
    const method = u.pathname.split("/").pop();
    if (method === "getUpdates") { const deliver = () => { const out = updates; updates = []; json({ ok: true, result: out }); }; return updates.length ? deliver() : setTimeout(deliver, 100); }
    calls.push({ method, b, at: Date.now() });
    if (method === "sendMessage") { b._id = ++mid; return json({ ok: true, result: { message_id: b._id } }); }
    if (method === "createForumTopic") return json({ ok: true, result: { message_thread_id: ++nextTopic, name: b.name } });
    json({ ok: true, result: true });
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const of = (method) => calls.filter((c) => c.method === method).map((c) => c.b);
const sentIn = (thread) => of("sendMessage").filter((b) => b.message_thread_id === thread);
// replyTo: the message the human replies to ({message_id, text?, caption?}), as Telegram nests it
const say = (text, thread, replyTo) => { const id = ++mid; updates.push({ update_id: nextUpdateId++, message: { message_id: id, chat: { id: 42, type: "private" }, from: { id: 7, first_name: "Alice" }, text, ...(thread ? { message_thread_id: thread } : {}), ...(replyTo ? { reply_to_message: { chat: { id: 42, type: "private" }, ...replyTo } } : {}) } }); return id; };

// --- real relay ----------------------------------------------------------------------------------
const PORT = 20000 + Math.floor(Math.random() * 20000);
const RELAY = `http://127.0.0.1:${PORT}`;
const SECRET_FILE = path.join(tmp, "relay-secret");
let relay;
async function startRelay() {
  relay = spawn(process.execPath, [relayPath], {
    env: {
      ...process.env, MYNA_ENV: path.join(tmp, "no-such-env"), MYNA_PROVIDER: "telegram",
      TELEGRAM_BOT_TOKEN: "TESTTOKEN", TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: `http://127.0.0.1:${stub.address().port}`,
      RELAY_PORT: String(PORT), TELEGRAM_TOPIC_ROUND_GRACE: "0", MYNA_CHAT_PROGRESS_MS: "200",
      MYNA_TOPICS_FILE: path.join(tmp, "topics.json"), MYNA_PENDING_FILE: path.join(tmp, "pending.json"), MYNA_TELEGRAM_CHAT_FILE: path.join(tmp, "chat.json"),
      MYNA_RELAY_SECRET_FILE: SECRET_FILE, MYNA_CHAT_FILE: path.join(tmp, "chat-sessions.json"), MYNA_CHAT_TOPICS_FILE: path.join(tmp, "chat-topics.json"),
      MYNA_PROGRESS_FILE: path.join(tmp, "chat-progress"), // never the human's own /myna:murmur setting
      ...GOD_ENV,
    },
    stdio: ["ignore", "ignore", process.env.MYNA_TEST_VERBOSE ? "inherit" : "ignore"],
  });
  for (let i = 0; ; i++) {
    try { await fetch(`${RELAY}/health`, { signal: AbortSignal.timeout(500) }); break; }
    catch { if (i > 50) { console.error("❌ relay never came up"); process.exit(1); } await sleep(100); }
  }
}
async function stopRelay() { relay.kill(); await new Promise((r) => relay.once("exit", r)); }
await startRelay();
const chatOf = async (sid) => (await fetch(`${RELAY}/chat/session?session_id=${sid}`)).json();

// --- the engine: a stub `$` and the events --------------------------------------------------------
const ROOT = "/work/example-app";
// repo: what $.session.repo() answers ({root, remote}); the stub leaves it out unless given (an older CLI)
// pluginRoot / noProcess: $.plugin.root and $.process.run (the mod runs scripts/godmode.mjs for the phone's
// !myna:godmode-session) — the script runs under this node with the God mode files in the temp dir (GOD_ENV)
function engine({ sid, env = {}, interactive = true, store = new Map(), root = ROOT, repo, pluginRoot = "/x", noProcess = false, info }) {
  const hooks = [];
  register((event, a, b) => { const [match, hook] = b ? [a, b] : [null, a]; hooks.push({ event, match, hook }); return { catch() { return this; } }; });
  const S = { sid, status: undefined, submits: [], runs: [], execs: [], timers: new Set(), store, posts: [], repo };
  const $ = {
    plugin: { name: "myna", root: pluginRoot },
    ...(noProcess ? {} : { process: { run: async (argv, init = {}) => {
      S.execs.push(argv);
      if (S.slowOn && argv.at(-1) === "on") await sleep(S.slowOn); // a slow start of the script: room for a session end
      const r = spawnSync(argv[0] === "node" ? process.execPath : argv[0], argv.slice(1), { env: { ...process.env, ...GOD_ENV }, input: init.stdin, encoding: "utf8" });
      return { exitCode: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
    } } }),
    http: { fetch: async (url, init = {}) => { S.posts.push({ url, body: init.body }); const r = await fetch(url, { method: init.method, headers: init.headers, body: init.body }); return { status: r.status, ok: r.ok, headers: {}, text: await r.text() }; } },
    fs: { read: async (p) => fs.readFileSync(p, "utf8") },
    session: {
      ...(repo ? { repo: async () => S.repo } : {}),
      ...(info ? { info: async () => info(S) } : {}), // left out unless given, like a CLI without $.session.info
      id: async () => S.sid, root: async () => root, cwd: async () => root,
      usage: async () => ({ startedAt: 0, context: { tokens: 84000, window: 200000, percent: 42 }, rateLimits: [{ kind: "five_hour", percentUsed: 23.5, resetsAt: "2026-10-17T07:00:00Z" }, { kind: "seven_day", percentUsed: 7 }], cost: { usd: 1.234 } }),
    },
    ui: { status: (t) => { S.status = t; } },
    prompt: { submit: async ({ text }) => { S.submits.push(text); return { text }; } },
    // like the engine: a local command prints text, a prompt command (skill / markdown) resolves bare and starts a turn,
    // a panel command resolves bare and starts nothing
    command: {
      list: async () => [
        { name: "compact", source: "builtin" }, { name: "model", source: "builtin" }, { name: "usage", source: "builtin" },
        { name: "probe:hello", source: "plugin" }, { name: "probe:panel", source: "plugin" },
      ],
      run: async ({ command, args = "" }) => {
        S.runs.push(`${command} ${args}`.trim());
        if (command === "compact") return { text: "Compacted." };
        if (command === "model") return { text: `Set model to ${args}` };
        if (command === "probe:hello" || command === "probe:panel") return {};
        if (command === "probe:held") return new Promise(() => {});
        throw new Error(`myna: $.command.run: no command named /${command} in this session`);
      },
    },
    clock: { every: (ms, fn) => { const h = setInterval(fn, 100); S.timers.add(h); return { cancel: () => { clearInterval(h); S.timers.delete(h); } }; } },
    store: { get: async (k) => store.get(k), set: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { store.delete(k); }, keys: async () => [...store.keys()] },
    env: { get: async (n) => ({ HOME: tmp, MYNA_ENV: path.join(tmp, "no-such-env"), RELAY_PORT: String(PORT), MYNA_RELAY_SECRET_FILE: SECRET_FILE, ...env })[n] },
  };
  const fire = async (event, e, result = e) => {
    for (const h of hooks.filter((x) => x.event === event && (!x.match || Object.entries(x.match).every(([k, v]) => e[k] === v)))) {
      if (event === "turn.step") {
        const gen = h.hook($, e, async function* () { return result; });
        let r; do r = await gen.next(); while (!r.done); return r.value;
      }
      return h.hook($, e, async () => result);
    }
    return result;
  };
  return {
    S, fire,
    start: () => fire("session.start", { cwd: root, surface: interactive ? "terminal" : null, isInteractive: interactive }),
    end: (reason = "prompt_input_exit") => fire("session.end", { reason, sessionId: S.sid }),
    cmd: (command, args = "") => fire("command.run", { command, args, origin: { kind: "composer" } }),
    // a prompt entering the session, as the engine stamps it (turnId: delivered into a running turn)
    submit: (text, origin, extra = {}) => fire("prompt.submit", { text, origin, wait: false, ...extra }),
    // what the engine does with a submitted prompt: a turn whose text is the framed prompt
    turn: async (text, { steps = [], answer = "done", agentSteps = [] } = {}) => {
      const turnId = `t${Math.random()}`;
      await fire("turn.start", { text, turnId });
      for (const s of agentSteps) await fire("turn.step", { turnId, index: 0, agentId: "sub1" }, { answer: s.text || "", toolUses: s.tools, stopReason: "tool_use" });
      for (const [i, s] of steps.entries()) await fire("turn.step", { turnId, index: i }, { answer: s.text || "", toolUses: s.tools, stopReason: "tool_use" });
      await fire("turn.complete", { answer, durationMs: 1, isAborted: false, turnId, reason: "answer" });
    },
    framed: (t) => `The myna plugin sent a message: ${t}\n\nThis is how Claude Code surfaces a prompt a plugin starts this turn in the user's place.`,
    stop: () => { for (const h of S.timers) clearInterval(h); S.timers.clear(); },
  };
}

// 0) pure helpers
ok(birdFor("example-app") === "egret" && birdFor("Myna") === "magpie" && birdFor("scout") === "swift", "bird nickname alliterates with the repo dir (example → egret, myna → magpie, never myna)");
ok(typeof birdFor("123", () => 0) === "string" && birdFor("123", () => 0).length > 0, "no letter → some bird");
{
  const s = slimInput({ file_path: "/a/b.txt", content: "x".repeat(10000), todos: Array(500).fill({ content: "y".repeat(50) }) });
  ok(s.file_path === "/a/b.txt" && s.content.length <= 301 && s.todos.length === 500 && JSON.stringify(s).length < 3500, "tool input slimmed (long strings cut, big arrays keep only their length)");
}
ok(turnSource("hi", [{ kind: "composer" }]) === null && turnSource("hi", [{ kind: "bridge" }]) === null && turnSource("x", [{ kind: "sdk" }]) === null && turnSource("plain") === null,
  "turnSource: typed (composer / bridge / sdk) or nothing to go by → a person's prompt");
ok(turnSource("<task-notification>", [{ kind: "composer" }, { kind: "task-notification" }]) === null, "turnSource: a turn carrying a typed prompt counts as typed");
ok(turnSource("x", [{ kind: "scheduled-trigger" }]) === "⏰ 排程" && turnSource("x", [{ kind: "channel", server: "slack" }]) === "📡 slack 頻道訊息"
  && turnSource("x", [{ kind: "peer-send-message" }]) === "🔗 其他 session 的訊息" && turnSource("x", [{ kind: "channel" }]) === "📡 頻道訊息",
  "turnSource: schedule / channel / SendMessage → their labels");
ok(turnSource("  <\\task-notification> x") === "⚙ 背景通知" && turnSource("<teammate-message>") === "🔗 其他 session 的訊息" && turnSource("x", [{ kind: "some-new-kind" }]) === null,
  "turnSource: framing marks (also the rewritten \"<\\tag\"); an unknown kind with plain text stays typed");

ok(replyLine(undefined) === "" && replyLine(null) === "", "replyLine: not a reply → nothing");
ok(replyLine({ message_id: 1, text: "要開工 MT-1 嗎？\n\n① 好\n② 不要" }) === "（回覆這則，只是引用、不是新的指示：「要開工 MT-1 嗎？ ① 好 ② 不要」）\n",
  "replyLine: the replied message on one line, labeled as a quote");
ok(replyLine({ message_id: 1, text: "" }) === "（回覆一則沒有文字的訊息）\n" && replyLine({ message_id: 1 }) === "（回覆一則沒有文字的訊息）\n", "replyLine: a reply to a message with no text says so");
{
  const long = replyLine({ message_id: 1, text: "字".repeat(500) });
  ok(long.includes(`「${"字".repeat(200)}…」`) && !long.includes("字".repeat(201)), "replyLine: a long message is clipped to 200 characters");
  const emoji = replyLine({ message_id: 1, text: "😀".repeat(300) });
  ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), "replyLine: clipping never splits a character");
}

// 1) who chats by default
{
  const p = engine({ sid: "s-p", interactive: false }); await p.start(); await sleep(400);
  const off = engine({ sid: "s-off", env: { MYNA_CHAT: "off" } }); await off.start(); await sleep(400);
  ok(!(await chatOf("s-p")).chat && !(await chatOf("s-off")).chat,
    "-p / SDK and MYNA_CHAT=off → not registered");
  const pOn = engine({ sid: "s-pon", interactive: false, env: { MYNA_CHAT: "on", MYNA_CHAT_NICK: "Scout" } }); await pOn.start();
  const j = await until(async () => { const c = await chatOf("s-pon"); return c.chat && c; });
  ok(j?.nick === "scout", `MYNA_CHAT=on registers a -p session; MYNA_CHAT_NICK wins over the bird (nick "${j?.nick}")`);
  await pOn.end(); for (const x of [p, off, pOn]) x.stop();
}

// 2) a terminal session registers as egret, its own topic
const store = new Map();
let A = engine({ sid: "s-a", store });
await A.start();
const reg = await until(async () => { const c = await chatOf("s-a"); return c.chat && c; });
const topicA = (await until(() => of("createForumTopic").find((t) => t.name === "💬 egret · example-app")) && nextTopic);
ok(reg?.nick === "egret" && of("createForumTopic").some((t) => t.name === "💬 egret · example-app"), `terminal session registers by itself as "egret", topic "💬 egret · example-app"`);
ok(await until(() => A.S.status === "💬 egret"), `status line: "${A.S.status}"`);

// 3) a phone message → a prompt, only while idle, one at a time
const m1 = say("list the files", topicA);
await until(() => A.S.submits.length === 1);
ok(A.S.submits[0] === "[Telegram · Alice] list the files", `phone message submitted as a prompt: "${A.S.submits[0]}"`);
ok(await until(() => of("setMessageReaction").some((r) => r.message_id === m1)), "…and marked 👀 when taken");
say("and then?", topicA);
await sleep(600);
ok(A.S.submits.length === 1, "a second message waits while the first has not started its turn");
await A.fire("turn.start", { text: A.framed(A.S.submits[0]), turnId: "tp" });
await sleep(400);
ok(A.S.submits.length === 1, "…and while that turn runs");
await A.fire("turn.step", { turnId: "tp", index: 0, agentId: "sub1" }, { answer: "", toolUses: [{ name: "Grep", input: { pattern: "SUBAGENT" } }], stopReason: "tool_use" });
await A.fire("turn.step", { turnId: "tp", index: 1 }, { answer: "Let me look.", toolUses: [{ name: "Bash", input: { command: "ls -la" } }, { name: "Write", input: { file_path: `${ROOT}/notes.md`, content: "z".repeat(400000) } }], stopReason: "tool_use" });
const prog = await until(() => sentIn(topicA).find((s) => /🔧 Bash: ls -la/.test(s.text)));
ok(prog?.disable_notification === true && /💭 Let me look\./.test(prog.text) && /🔧 Write: notes\.md/.test(prog.text),
  "phone turn: one silent progress message with the interim text and both tool calls (a 400 KB Write slimmed)");
ok(!/🖥/.test(prog?.text || "") && !sentIn(topicA).some((s) => /SUBAGENT/.test(s.text)), "…no 🖥 echo of the phone's own prompt, and the subagent's step left out");
await A.fire("turn.complete", { answer: "Here are the files.", durationMs: 1, isAborted: false, turnId: "tp", reason: "answer" });
const ans = await until(() => sentIn(topicA).find((s) => s.text === "Here are the files."));
ok(ans && !ans.disable_notification, "final answer sent as its own message, with a push");
await until(() => A.S.submits.length === 2);
ok(A.S.submits[1] === "[Telegram · Alice] and then?", "the waiting message is taken once the turn is over");
await A.turn(A.framed(A.S.submits[1]), { answer: "ok" });

// 4) a terminal turn is reported too, with its prompt
await A.turn("run the tests", { steps: [{ tools: [{ name: "Bash", input: { command: "npm test" } }] }], answer: "all green" });
// a progress message as it reads now: its first text, or the latest edit of it
const latest = (m) => m && ([...of("editMessageText")].reverse().find((e) => e.message_id === m._id)?.text ?? m.text);
const tprog = await until(() => sentIn(topicA).find((s) => /🖥 run the tests/.test(s.text)));
ok(await until(() => /🔧 Bash: npm test/.test(latest(tprog) || "")) && await until(() => sentIn(topicA).some((s) => s.text === "all green")), "terminal turn: 🖥 prompt + tool line in progress, then the answer");

// 4a) a turn nobody typed: a background notification, a Monitor event, another session's message,
// another plugin's prompt → one short label, never its text and never 🖥; typed at the terminal → 🖥 as before
{
  // the progress message of the turn whose tool ran `marker`, as it reads now
  const progressOf = async (marker) => (await until(() => sentIn(topicA).map(latest).find((t) => t.includes(`echo ${marker}`)))) || "";
  const run = async (text, marker, origin, extra) => {
    if (origin) await A.submit(text, origin, extra);
    await A.turn(text, { steps: [{ tools: [{ name: "Bash", input: { command: `echo ${marker}` } }] }], answer: `answer ${marker}` });
    await until(() => sentIn(topicA).some((s) => s.text === `answer ${marker}`));
    return progressOf(marker);
  };
  const ECHO = "那你覺得準則應該跟專案repo還是跟著PM Lead";
  const notif = `<task-notification> <task-id>k4t6klice</task-id> <status>completed</status> <summary>MCP task k4t6klice (plugin:myna:myna/ask_human) completed.</summary> <result> {"kind":"message","text":"${ECHO}"} </result> </task-notification>`;
  let p = await run(notif, "BG1", { kind: "task-notification" });
  ok(/^⚙ 背景通知$/m.test(p) && !p.includes("🖥") && !p.includes(ECHO) && /🔧 Bash: echo BG1/.test(p),
    `a background task's <task-notification> → "⚙ 背景通知", not 🖥 with the human's own words: ${JSON.stringify(p)}`);
  ok(!sentIn(topicA).some((s) => s.text.includes(ECHO)), "…its text is nowhere on the phone");
  p = await run("<task-notification> <task-id>bmon1</task-id> <event>Monitor: build finished</event> </task-notification>", "MON", { kind: "task-notification" });
  ok(/^⚙ 背景通知$/m.test(p) && !/Monitor: build/.test(p) && !p.includes("🖥"), `a Monitor event → "⚙ 背景通知": ${JSON.stringify(p)}`);
  const gate = `<cross-session-message from="uds:x" from-name="worker"> WORKER-GATE v1 g-1 {"source":"ask_human","questions":[{"question":"LONG"}]} </cross-session-message>`;
  p = await run(gate, "PEER", { kind: "peer" });
  ok(/^🔗 其他 session 的訊息$/m.test(p) && !/WORKER-GATE/.test(p) && !p.includes("🖥"), `another session's message (a WORKER-GATE) → "🔗 其他 session 的訊息": ${JSON.stringify(p)}`);
  p = await run("The engram plugin sent a message: remember this\n\nThis is how Claude Code surfaces a prompt a plugin starts", "PLUG", { kind: "plugin", name: "engram" });
  ok(/^🧩 engram plugin$/m.test(p) && !/remember this/.test(p) && !p.includes("🖥"), `another plugin's prompt → "🧩 engram plugin": ${JSON.stringify(p)}`);
  p = await run("check the build", "TERM", { kind: "composer" });
  ok(/^🖥 check the build$/m.test(p), `typed at the terminal (origin composer) → 🖥 as before: ${JSON.stringify(p)}`);
  // no origin to go by (an older CLI, or unclassified): the engine's framing decides; plain text stays 🖥
  p = await run(notif.replace("k4t6klice", "old1"), "OLD1");
  ok(/^⚙ 背景通知$/m.test(p) && !p.includes(ECHO), `no prompt.submit (older CLI) + <task-notification> → "⚙ 背景通知": ${JSON.stringify(p)}`);
  p = await run(`<\\cross-session-message from="uds:y"> hello </\\cross-session-message>`, "OLD2", { kind: "unclassified" });
  ok(/^🔗 其他 session 的訊息$/m.test(p) && !p.includes("🖥"), `unclassified + a rewritten "<\\cross-session-message" → "🔗": ${JSON.stringify(p)}`);
  p = await run("why is it red", "UNC", { kind: "unclassified" });
  ok(/^🖥 why is it red$/m.test(p), `unclassified, no framing → 🖥 (better an extra line than a person's prompt left out): ${JSON.stringify(p)}`);
  // a notification delivered into a running turn (turnId) is not this turn's origin; a typed prompt
  // delivered that way is not kept to mislabel a later turn either
  await A.submit("run lint", { kind: "composer" }, { turnId: "busy" });
  p = await run("<task-notification> run lint done </task-notification>", "LATE");
  ok(/^⚙ 背景通知$/m.test(p) && !p.includes("🖥"), `a typed prompt delivered into a running turn is not matched to a later notification: ${JSON.stringify(p)}`);
  // a subagent's run (agentId) is no turn of its own on the phone
  calls.length = 0;
  await A.fire("turn.start", { text: "SUBAGENT PROMPT", turnId: "sa", agentId: "sub9" });
  await sleep(500);
  ok(!sentIn(topicA).some((s) => /SUBAGENT PROMPT/.test(s.text)), "a subagent's turn.start → no 🖥 line with its prompt");
  await A.fire("turn.complete", { answer: "", durationMs: 1, isAborted: false, turnId: "sa", agentId: "sub9", reason: "answer" });
}

// 4b) what piled up during a turn goes in as ONE prompt; a "/command" comes alone and runs as a command
{
  const runTurn = async (text, answer = "ok") => { await A.fire("turn.start", { text, turnId: `t${text.length}` }); return { done: () => A.fire("turn.complete", { answer, durationMs: 1, isAborted: false, turnId: `t${text.length}`, reason: "answer" }) }; };
  // a phone turn is running…
  say("first", topicA);
  await until(() => A.S.submits.at(-1) === "[Telegram · Alice] first");
  const t1 = await runTurn(A.framed(A.S.submits.at(-1)));
  const n = A.S.submits.length;
  const ids = [say("one", topicA), say("two", topicA), say("three", topicA)];
  await sleep(600);
  ok(A.S.submits.length === n, "three messages while a turn runs → all wait");
  await t1.done();
  await until(() => A.S.submits.length === n + 1);
  await sleep(500);
  ok(A.S.submits.length === n + 1 && A.S.submits.at(-1) === "[Telegram · Alice] one\n\n[Telegram · Alice] two\n\n[Telegram · Alice] three",
    `turn over → ONE prompt with all three: ${JSON.stringify(A.S.submits.at(-1))}`);
  ok(await until(() => ids.every((id) => of("setMessageReaction").some((r) => r.message_id === id))), "…each marked 👀");
  await (await runTurn(A.framed(A.S.submits.at(-1)))).done();

  // a message sent as a Telegram reply: the replied message goes in first, quoted; in a batch only the
  // replies get it; a reply to a message with no text (a photo) says so
  const QUOTE = "（回覆這則，只是引用、不是新的指示：「我要做：① 開工 MT-1 ② 合併 #9 要照做嗎？」）\n";
  say("好", topicA, { message_id: 555, text: "我要做：① 開工 MT-1\n② 合併 #9\n要照做嗎？" });
  await until(() => A.S.submits.at(-1)?.endsWith("好"));
  ok(A.S.submits.at(-1) === `[Telegram · Alice] ${QUOTE}好`, `a reply → the replied message quoted before the words: ${JSON.stringify(A.S.submits.at(-1))}`);
  const t0 = await runTurn(A.framed(A.S.submits.at(-1)));
  const m = A.S.submits.length;
  say("先別做 ②", topicA, { message_id: 555, text: "我要做：① 開工 MT-1\n② 合併 #9\n要照做嗎？" });
  say("另外一件事", topicA);
  say("這張圖", topicA, { message_id: 556, caption: "" });
  await sleep(600);
  await t0.done();
  await until(() => A.S.submits.length === m + 1);
  ok(A.S.submits.at(-1) === `[Telegram · Alice] ${QUOTE}先別做 ②\n\n[Telegram · Alice] 另外一件事\n\n[Telegram · Alice] （回覆一則沒有文字的訊息）\n這張圖`,
    `batched: only the replies carry a quote: ${JSON.stringify(A.S.submits.at(-1))}`);
  await (await runTurn(A.framed(A.S.submits.at(-1)))).done();
  // a "!command" sent as a reply still runs as the command; its args are not touched
  const before = A.S.submits.length;
  say("!model sonnet", topicA, { message_id: 555, text: "我要做：① 開工 MT-1" });
  ok(await until(() => A.S.runs.at(-1) === "model sonnet") && A.S.submits.length === before, "a !command sent as a reply → runs as the command, no prompt");

  // a local command: runs, its output is the answer (pushed), no prompt
  calls.length = 0;
  const submitsAt = A.S.submits.length;
  say("!compact", topicA);
  const costAns = await until(() => sentIn(topicA).find((s) => s.text === "Compacted."));
  ok(A.S.runs.at(-1) === "compact" && costAns && !costAns.disable_notification && A.S.submits.length === submitsAt, `"!compact" from the phone → ran /compact, its output back as the answer`);

  // !usage (and full-width ！cost): answered by the mod from $.session.usage(), the built-in never run
  const runsAt = A.S.runs.length;
  say("!usage", topicA);
  const use = await until(() => sentIn(topicA).find((s) => /^📊 egret 的用量/.test(s.text)));
  ok(use && /context:42%\(84k \/ 200k tokens\)/.test(use.text) && /5 小時額度:已用 23\.5%,\d+\/\d+ \d\d:00 重置/.test(use.text) && /7 天額度:已用 7%$/m.test(use.text) && /US\$1\.23/.test(use.text),
    `"!usage" → ${JSON.stringify(use?.text)}`);
  calls.length = 0;
  say("！Cost", topicA);
  ok(!!(await until(() => sentIn(topicA).find((s) => /^📊 egret 的用量/.test(s.text)))) && A.S.runs.length === runsAt, "\"！Cost\" (full-width, any case) → the same summary; no built-in run");
  // another built-in run bare (a terminal panel) → refused, not run; with arguments it runs
  say("!model", topicA);
  const refused = await until(() => sentIn(topicA).find((s) => /!model 不帶參數會在終端機開面板/.test(s.text)));
  ok(refused && A.S.runs.length === runsAt, `"!model" → refused: ${JSON.stringify(refused?.text)}`);
  say("!model opus", topicA);
  ok(!!(await until(() => sentIn(topicA).find((s) => s.text === "Set model to opus"))) && A.S.runs.at(-1) === "model opus", "\"!model opus\" → runs, its text back");
  // no text and no turn (a panel after all) → the phone is told after a while
  say("!probe:panel", topicA);
  const quiet = await until(() => sentIn(topicA).find((s) => s.text === "✅ !probe:panel 已在終端機執行,但它沒有文字結果可以傳回來。"), 9000);
  ok(quiet && A.S.runs.at(-1) === "probe:panel", "a command with no text and no turn → \"已在終端機執行,沒有文字結果\"");

  // a prompt command: its turn is the phone's (no 🖥 echo), and the next message flows after it
  say("!probe:hello world", topicA);
  await until(() => A.S.runs.at(-1) === "probe:hello world");
  ok(A.S.runs.at(-1) === "probe:hello world", "\"!probe:hello world\" → $.command.run({command: \"probe:hello\", args: \"world\"})");
  say("after it", topicA);
  await sleep(500);
  ok(!A.S.submits.includes("[Telegram · Alice] after it"), "…the next message waits for the command's turn");
  await A.turn("<command-message>probe:hello</command-message>\n<command-name>/probe:hello</command-name>\n<command-args>world</command-args>",
    { steps: [{ tools: [{ name: "Bash", input: { command: "echo hi" } }] }], answer: "HELLO-CMD world" });
  const cprog = await until(() => sentIn(topicA).find((s) => /echo hi/.test(s.text)));
  ok(cprog && !/🖥/.test(cprog.text), "…its turn reported as the phone's (no 🖥 echo)");
  await until(() => A.S.submits.includes("[Telegram · Alice] after it"));
  ok(A.S.submits.at(-1) === "[Telegram · Alice] after it", "…then the next message goes in");
  await A.turn(A.framed(A.S.submits.at(-1)));

  // text, a command, text — while busy: the text before the command, then the command, then the rest
  say("first", topicA);
  await until(() => A.S.submits.at(-1) === "[Telegram · Alice] first");
  const t2 = await runTurn(A.framed("[Telegram · Alice] first") + " ");
  say("alpha", topicA); say("!compact", topicA); say("beta", topicA);
  await sleep(500);
  const runsBefore = A.S.runs.length;
  await t2.done();
  await until(() => A.S.submits.at(-1) === "[Telegram · Alice] alpha");
  ok(A.S.submits.at(-1) === "[Telegram · Alice] alpha", "text / command / text → \"alpha\" alone first (a command never rides along)");
  await A.turn(A.framed("[Telegram · Alice] alpha"));
  await until(() => A.S.runs.length > runsBefore);
  ok(A.S.runs.at(-1) === "compact", "…then !compact runs");
  await until(() => A.S.submits.at(-1) === "[Telegram · Alice] beta");
  ok(A.S.submits.at(-1) === "[Telegram · Alice] beta", "…then \"beta\"");
  await A.turn(A.framed("[Telegram · Alice] beta"));

  // not a command after all → plain text; our own /myna:nick is answered by the mod itself
  say("!123 是什麼", topicA);
  await until(() => A.S.submits.at(-1) === "[Telegram · Alice] !123 是什麼");
  ok(A.S.submits.at(-1) === "[Telegram · Alice] !123 是什麼", "an unknown \"!123 …\" → submitted as plain text");
  await A.turn(A.framed(A.S.submits.at(-1)));
  // a "/command" is not forwarded at all: the relay tells the human to type "!" instead
  calls.length = 0;
  const runsNow = A.S.runs.length, subsNow = A.S.submits.length;
  say("/cost", topicA);
  const hint = await until(() => sentIn(topicA).find((s) => /請在 session 的 topic 裡改打「!cost」/.test(s.text)));
  await sleep(400);
  ok(hint && A.S.runs.length === runsNow && A.S.submits.length === subsNow, `"/cost" → not run, hint: ${JSON.stringify(hint?.text)}`);
  say("!myna:nick plover", topicA);
  const nickAns = await until(() => sentIn(topicA).find((s) => s.text === "💬 暱稱改為 plover。"));
  ok(nickAns && (await chatOf("s-a")).nick === "plover" && !A.S.runs.some((r) => r.startsWith("myna:")), "\"!myna:nick plover\" from the phone → renamed by the mod itself, answered in the topic");
  say("!myna:nick egret", topicA);
  await until(async () => (await chatOf("s-a")).nick === "egret");
}

// 5) /myna:nick
{
  const r = await A.cmd("myna:nick", "Heron");
  ok(/heron/.test(r.text) && (await chatOf("s-a")).nick === "heron" && of("editForumTopic").some((t) => t.name === "💬 heron · example-app"), `/myna:nick Heron → "${r.text}", topic renamed`);
  ok(A.S.status === "💬 heron", "status line follows");
  ok(/heron/.test((await A.cmd("myna:nick")).text), "/myna:nick without a name shows it");
}

// 6) the relay restarts (tokens gone) → the mod registers again by itself
{
  await stopRelay(); await startRelay();
  const m = say("still there?", topicA);
  await until(() => A.S.submits.includes("[Telegram · Alice] still there?"), 8000);
  ok(A.S.submits.includes("[Telegram · Alice] still there?") && (await chatOf("s-a")).nick === "heron", "after a relay restart: re-registered (same nick), messages flow again");
  ok(await until(() => of("setMessageReaction").some((r) => r.message_id === m)), "…👀 on it");
  await A.turn(A.framed("[Telegram · Alice] still there?"), { answer: "yes" });
}

// 7) /myna:chat off | on
{
  const r = await A.cmd("myna:chat", "off");
  ok(/關閉/.test(r.text) && !(await chatOf("s-a")).chat && A.S.status === undefined, `/myna:chat off → "${r.text}", unregistered, status cleared`);
  ok(await until(() => of("editForumTopic").some((t) => t.name === "🔒 heron · example-app")), "…topic kept as 🔒");
  ok(store.get("chat:s-a")?.on === false, "…remembered for this session");
  const r2 = await A.cmd("myna:chat", "on");
  ok(/開啟/.test(r2.text) && (await chatOf("s-a")).chat && /heron/.test(r2.text), `/myna:chat on → "${r2.text}"`);
  ok(/heron/.test((await A.cmd("myna:chat")).text), "/myna:chat without an argument reports the state");
}

// 8) the session ends; a resume (same id, same store) comes back as heron in the same topic
{
  await A.end(); A.stop();
  ok(!(await chatOf("s-a")).chat, "session.end → closed at the relay");
  const before = of("createForumTopic").length;
  A = engine({ sid: "s-a", store });
  await A.start();
  const c = await until(async () => { const x = await chatOf("s-a"); return x.chat && x; });
  ok(c?.nick === "heron" && of("createForumTopic").length === before && of("editForumTopic").at(-1)?.name === "💬 heron · example-app",
    "resume → same nick (heron), same topic reopened as 💬");
}

// 9) /clear (or an in-app /resume): the process goes on under another session id → the old one closes, that one registers
{
  await A.end("clear");
  A.S.sid = "s-a2";
  const c = await until(async () => { const x = await chatOf("s-a2"); return x.chat && x; });
  ok(!(await chatOf("s-a")).chat && c?.nick === "egret", `/clear → old session closed, new one registered as "${c?.nick}"`);
  await A.end("resume");
  A.S.sid = "s-a";
  const back = await until(async () => { const x = await chatOf("s-a"); return x.chat && x; });
  ok(!(await chatOf("s-a2")).chat && back?.nick === "heron", `in-app /resume back to the first session → it chats again as "${back?.nick}"`);
  await A.end(); A.stop();
}

// 9b) the project stamp's input (tree transport): the git origin is frozen at session start — a remote changed
// afterwards (the AI editing .git/config) never reaches a registration, not even a later one
{
  const G = engine({ sid: "s-g", repo: { root: ROOT, remote: "git@github.com:owner/repo.git" } });
  await G.start();
  G.S.repo = { root: ROOT, remote: "https://github.com/someone/else.git" };
  await until(async () => (await chatOf("s-g")).chat);
  const regs = () => G.S.posts.filter((p) => p.url.endsWith("/chat/register")).map((p) => JSON.parse(p.body));
  await stopRelay(); await startRelay(); // the relay forgets the token → the mod registers again
  await until(() => regs().length >= 2, 10000);
  ok(regs().length >= 2 && regs().every((b) => b.project_remote === "git@github.com:owner/repo.git" && !b.project_untrusted), "registration sends the remote frozen at session start (also after a re-registration)");
  // /clear: the process goes on under another id that had nothing frozen before the AI ran → untrusted, no remote
  await G.end("clear"); G.S.sid = "s-g2";
  await until(async () => (await chatOf("s-g2")).chat);
  const last = regs().at(-1);
  ok(last.session_id === "s-g2" && last.project_untrusted === true && !("project_remote" in last), "after /clear the new session id registers as project_untrusted, without the old remote");
  const N = engine({ sid: "s-n" }); await N.start();
  await until(async () => (await chatOf("s-n")).chat);
  ok(N.S.posts.filter((p) => p.url.endsWith("/chat/register")).every((p) => !("project_remote" in JSON.parse(p.body))), "no $.session.repo (an older CLI) → registers as before, without project_remote");
  await G.end(); await N.end(); G.stop(); N.stop();
}

// 9b) God mode for one session from the phone, and another session's "!…" never switching God mode (v0.29.0)
{
  const flagOf = (sid) => path.join(GOD_ENV.MYNA_GODMODE_SESSIONS_DIR, sid);
  const unsentLines = () => { try { return fs.readFileSync(GOD_ENV.MYNA_GODMODE_UNSENT_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  // a fake relay: what the mod's own calls need, and every answer the test wants to give (the real relay's side
  // of the "godmode-session" question is test/smoke-godmode.mjs and, in tree mode, test/smoke-tree.mjs)
  const F = { inbox: [], asks: [], cancels: [], notices: [], progress: [], answers: new Map(), polled: new Set(), notifyStatus: 200, n: 0 };
  const fake = http.createServer((req, res) => {
    const json = (o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      const b = (() => { try { return JSON.parse(body || "{}"); } catch { return {}; } })(), p = new URL(req.url, "http://x").pathname;
      if (p === "/chat/register") return json({ token: "tok", nick: "egret", topic: 5, queued: 0 });
      if (p === "/chat/take") return json({ messages: F.inbox.splice(0, 1), queued: F.inbox.length });
      if (p === "/chat/progress") { F.progress.push(b); return json({}); }
      if (p === "/ask") { F.asks.push(b); return json({ request_id: `a${++F.n}` }); }
      if (p.startsWith("/answer/")) { const id = p.split("/").pop(); F.polled.add(id);if (F.answers.has(id)) { const a = F.answers.get(id); F.answers.delete(id); return json(a); } return setTimeout(() => json({ kind: "pending" }), 100); }
      if (p.startsWith("/cancel/")) { F.cancels.push(p.split("/").pop()); return json({ cancelled: true }); }
      if (p === "/notify") { F.notices.push(b); return setTimeout(() => json(F.notifyStatus === 200 ? { ok: true } : { error: "refused" }, F.notifyStatus), F.notifyDelay || 0); }
      json({});
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const FAKE = `http://127.0.0.1:${fake.address().port}`;
  const SID = "5e55105e-0000-4000-8000-000000000001";
  const X = engine({ sid: SID, env: { MYNA_RELAY_URL: FAKE }, pluginRoot: REPO });
  await X.start();
  await until(() => X.S.status === "💬 egret");
  // the mod's own answers about God mode (a turn's "done" is a progress post too)
  const replies = () => F.progress.filter((x) => x.event === "done" && /^(🔓|⚠️)/.test(x.text || "")).map((x) => x.text);
  const phone = (text) => F.inbox.push({ text, from: "Alice" });
  const peer = (text) => F.inbox.push({ text, via: "session", from: "kite@p", peer: { owner: "tailscale:stanley@example.com", project: "owner/repo" } });
  const nextReply = async (fn) => { const n = replies().length; await fn(); return until(() => replies()[n], 8000); };
  // a submitted prompt holds the next take until its turn starts: run that turn
  const submitted = async (fn) => { const n = X.S.submits.length; await fn(); const t = await until(() => X.S.submits[n], 8000); if (t) await X.turn(X.framed(t)); return t; };

  // held back for a minute at the terminal: said for what the human sent, not for another session's message alone
  for (const [who, send, want] of [["another session's message", () => peer("hello"), 0], ["the human's message", () => phone("hello"), 1], ]) {
    const n = X.S.submits.length;
    send(); await until(() => X.S.submits.length > n, 8000);
    skip(61000); await sleep(500);
    const said = () => F.progress.filter((x) => x.text === STUCK_SENT).length;
    ok(X.S.submits.length === n + 1 && said() === want, `${who} not started after 60 s → ${want ? "said" : "nothing said"}`);
    await X.turn(X.framed(X.S.submits[n] || ""));
  }

  // another session's "!…" that would switch God mode: its quoted text, never a command, never a question
  for (const cmd of ["!myna:godmode on", "!myna:godmode-session on", "!myna:config godmode on", "！myna:godmode status", "!MYNA:GODMODE-SESSION off"]) {
    const runs = X.S.runs.length, execs = X.S.execs.length;
    const t = await submitted(() => peer(cmd));
    ok(!!t && t.startsWith("[Myna · 來自 session kite@p") && t.endsWith(`\n> ${cmd}`) && X.S.runs.length === runs && X.S.execs.length === execs && F.asks.length === 0,
      `another session's "${cmd}" → goes in as its quoted text: no $.command.run, no script, no question`);
  }
  {
    const runs = X.S.runs.length;
    peer("!compact");
    ok(await until(() => X.S.runs.length === runs + 1 && X.S.runs.at(-1) === "compact"), "…another session's other \"!command\" (!compact) runs as before");
    await sleep(300);
    const t = await submitted(() => phone("!myna:godmode status"));
    ok(X.S.runs.at(-1) === "myna:godmode status" && !!t, "the phone's own !myna:godmode … still goes to $.command.run (the machine-wide switch is unchanged)");
    const t2 = await submitted(() => phone("!myna:config godmode off"));
    ok(X.S.runs.at(-1) === "myna:config godmode off" && !!t2, "…and so does the phone's !myna:config godmode …");
  }

  // the phone's !myna:godmode-session: answered by the mod
  let r = await nextReply(() => phone("!myna:godmode-session on please"));
  ok(/用法/.test(r || "") && F.asks.length === 0 && !fs.existsSync(flagOf(SID)), `"on" with anything after it → refused with the usage, no question (${JSON.stringify(r)})`);
  r = await nextReply(() => phone("!myna:godmode-session s-other on"));
  ok(/用法/.test(r || "") && F.asks.length === 0, "naming another session → refused the same way (only this topic's session)");
  r = await nextReply(() => phone("!myna:godmode-session"));
  ok(/God mode 關著/.test(r || "") && /5e55105e/.test(r), `no argument → the status of this session (${JSON.stringify(r)})`);

  phone("!myna:godmode-session on");
  const q = await until(() => F.asks[0], 8000);
  ok(q?.kind === "godmode-session" && q.approves === `myna:godmode-session on ${SID}` && q.session_id === SID && JSON.stringify(q.options) === JSON.stringify(["✅ 開", "不開"]) && /session egret（5e55105e）/.test(q.question) && /打字的人：Alice/.test(q.question),
    `"on" → one question to the relay: kind godmode-session, this session's id, approves, ✅ 開 / 不開, who typed (${JSON.stringify(q?.question)})`);
  ok(!fs.existsSync(flagOf(SID)) && !X.S.execs.some((a) => a.at(-1) === "on"), "…nothing is turned on by typing");
  r = await nextReply(() => phone("!myna:godmode-session on"));
  ok(/已經有一題在等 ✅/.test(r || "") && F.asks.length === 1, "\"on\" again while that question waits → no second question");
  // every answer but a ✅ pressed on the phone leaves it off
  const answer = (a) => nextReply(() => F.answers.set(`a${F.n}`, a));
  r = await answer({ kind: "selection", value: "✅ 開", by: "godmode" });
  ok(/沒有開/.test(r || "") && !fs.existsSync(flagOf(SID)), "a ✅ that God mode pressed (by: godmode) → not turned on");
  for (const [a, what, re] of [[{ kind: "selection", value: "不開" }, "「不開」", /選了不開/], [{ kind: "message", text: "開啦" }, "a ✍️ reply", /文字回覆/], [{ kind: "cancelled" }, "a cancelled question", /沒有開/], [{ kind: "aborted" }, "⏹", /沒有開/],
    [{ kind: "unreachable", error: "tree mode: no Telegram account is bound" }, "unreachable (no tree mode / no bot / owner not bound)", /手機開不了；請在那個 session 的終端機打 \/myna:godmode-session on/]]) {
    const n = F.asks.length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    r = await answer(a);
    ok(re.test(r || "") && !fs.existsSync(flagOf(SID)), `${what} → not turned on, said so (${JSON.stringify(r)})`);
  }
  ok(F.notices.length === 0, "…and no notice went out for any of them");
  // the ✅ pressed on the phone → on: the flag file, a notice in the God mode topic, the phone told
  {
    const n = F.asks.length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    r = await answer({ kind: "selection", value: "✅ 開" });
    ok(/已開/.test(r || "") && fs.existsSync(flagOf(SID)), `the ✅ pressed on the phone → the session's flag file exists (${JSON.stringify(r)})`);
    const note = F.notices.at(-1);
    ok(F.notices.length === 1 && note.session_id === SID && note.text === "🔓 God mode 已從手機開給 session egret（5e55105e）｜打字：Alice｜session 結束就關", `…and one notice for the "🔓 God mode" topic (${JSON.stringify(note?.text)})`);
    const asks = F.asks.length;
    r = await nextReply(() => phone("!myna:godmode-session on"));
    ok(/已經開著/.test(r || "") && F.asks.length === asks, "\"on\" while it is on → says so, no question");
    r = await nextReply(() => phone("!myna:godmode-session status"));
    ok(/God mode 開著/.test(r || ""), "\"status\" → on");
    r = await nextReply(() => phone("!myna:godmode-session off"));
    ok(/God mode 關了/.test(r || "") && !fs.existsSync(flagOf(SID)) && F.asks.length === asks, "\"off\" → off at once, no question");
  }
  // the notice cannot go out → still on, the notice kept in the unsent file
  {
    F.notifyStatus = 502;
    const n = F.asks.length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    r = await answer({ kind: "selection", value: "✅ 開" });
    F.notifyStatus = 200;
    const u = unsentLines().at(-1);
    ok(/已開/.test(r || "") && fs.existsSync(flagOf(SID)) && u?.tool === "godmode-session" && u.session_id === SID && /HTTP 502/.test(u.reason) && /已從手機開給 session egret/.test(u.text), `the notice refused → still on, the notice in the unsent file (${u?.reason})`);
    await nextReply(() => phone("!myna:godmode-session off"));
  }
  // "off" retracts a question still waiting; so does the session's end — a ✅ after that turns nothing on
  {
    let n = F.asks.length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    const id1 = `a${F.n}`;
    await until(() => F.polled.has(id1)); // the mod has the question's id by now: it waits for the answer
    r = await nextReply(() => phone("!myna:godmode-session off"));
    ok(F.cancels.includes(id1) && /收回/.test(r || ""), "\"off\" while the question waits → the question is retracted too");
    n = F.asks.length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    const id2 = `a${F.n}`;
    await until(() => F.polled.has(id2));
    await X.end("clear");
    F.answers.set(id2, { kind: "selection", value: "✅ 開" });
    await sleep(800);
    ok(F.cancels.includes(id2) && !fs.existsSync(flagOf(SID)), "the session ends (/clear) while the question waits → retracted; a ✅ after that turns nothing on");
  }
  X.stop();
  // the ✅ and the session's end at the same moment: the flag is written while the session ends → taken back
  {
    const YS = "5e55105e-0000-4000-8000-000000000004";
    const Y = engine({ sid: YS, env: { MYNA_RELAY_URL: FAKE }, pluginRoot: REPO });
    await Y.start();
    await until(() => Y.S.status === "💬 egret");
    const n = F.asks.length, notices = F.notices.length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    Y.S.slowOn = 700;
    F.answers.set(`a${F.n}`, { kind: "selection", value: "✅ 開" });
    await until(() => Y.S.execs.some((a) => a.at(-1) === "on"), 8000); // the mod is acting on the ✅ now
    // …the SessionEnd hook runs first (nothing to delete yet), then the session ends — all before the flag is written
    spawnSync(process.execPath, [path.join(REPO, "scripts", "godmode-session-end.mjs")], { env: { ...process.env, ...GOD_ENV }, input: JSON.stringify({ session_id: YS, reason: "prompt_input_exit" }) });
    await Y.end("prompt_input_exit");
    ok(Y.S.execs.some((a) => a.at(-1) === "on") && Y.S.execs.at(-1).at(-1) === "off" && !fs.existsSync(flagOf(YS)) && F.notices.length === notices,
      "the session ends while a ✅ is being acted on (the SessionEnd hook already ran) → the flag written late is taken back, removal is the last thing done, no \"turned on\" notice");
    Y.stop();
  }
  // "off" typed while a ✅ is being acted on: the last word wins
  {
    const WS = "5e55105e-0000-4000-8000-000000000005";
    const W = engine({ sid: WS, env: { MYNA_RELAY_URL: FAKE }, pluginRoot: REPO });
    await W.start();
    await until(() => W.S.status === "💬 egret");
    let n = F.asks.length, notices = F.notices.length, said = replies().length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    W.S.slowOn = 1500;
    F.answers.set(`a${F.n}`, { kind: "selection", value: "✅ 開" });
    await until(() => W.S.execs.some((a) => a.at(-1) === "on"), 8000);
    phone("!myna:godmode-session off");                                   // typed while "on" is still being written
    await until(() => W.S.execs.filter((a) => a.at(-1) === "off").length >= 2, 10000); // the voided ✅'s own, then the off typed
    await sleep(300);
    const texts = replies().slice(said);
    ok(!fs.existsSync(flagOf(WS)) && F.notices.length === notices && !texts.some((t) => /已開/.test(t)) && W.S.execs.at(-1).at(-1) === "off",
      `"off" typed while a ✅ is being acted on → off: no flag, no "turned on" notice or reply (${JSON.stringify(texts)})`);
    // the session ends while the "turned on" notice is on its way: the flag goes, nothing says "on"
    W.S.slowOn = 0;
    n = F.asks.length; said = replies().length;
    phone("!myna:godmode-session on");
    await until(() => F.asks.length === n + 1, 8000);
    F.notifyDelay = 800;
    F.answers.set(`a${F.n}`, { kind: "selection", value: "✅ 開" });
    await until(() => fs.existsSync(flagOf(WS)), 8000); // written; the notice is being sent now
    await W.end("prompt_input_exit");
    F.notifyDelay = 0;
    await sleep(300);
    ok(!fs.existsSync(flagOf(WS)) && !replies().slice(said).some((t) => /已開/.test(t)) && W.S.execs.at(-1).at(-1) === "off",
      "the session ends while the notice is on its way → the flag is removed last, the phone is not told \"on\"");
    W.stop();
  }
  // a CLI without $.process: the phone is told to use the terminal
  {
    const O = engine({ sid: "5e55105e-0000-4000-8000-000000000002", env: { MYNA_RELAY_URL: FAKE }, pluginRoot: REPO, noProcess: true });
    await O.start();
    await until(() => O.S.status === "💬 egret");
    const n = F.asks.length;
    r = await nextReply(() => phone("!myna:godmode-session on"));
    ok(/不能從手機切 God mode/.test(r || "") && /終端機/.test(r) && F.asks.length === n, `no $.process in this CLI → said so, no question (${JSON.stringify(r)})`);
    await O.end(); O.stop();
  }
  fake.close();

  // the real relay, not in tree mode: the question comes back unreachable → "use the terminal", nothing on
  {
    const ZS = "5e55105e-0000-4000-8000-000000000003";
    const t0 = nextTopic;
    const Z = engine({ sid: ZS, pluginRoot: REPO });
    await Z.start();
    await until(async () => (await chatOf(ZS)).chat && nextTopic > t0);
    const topicZ = nextTopic;
    say("!myna:godmode-session on", topicZ);
    const told = await until(() => sentIn(topicZ).find((s) => /手機開不了；請在那個 session 的終端機打/.test(s.text || "")), 10000);
    ok(!!told && !fs.existsSync(flagOf(ZS)) && !of("sendMessage").some((b) => b.reply_markup && /開 God mode/.test(b.text || "")), "real relay without tree mode: !myna:godmode-session on → no question on the phone, \"use the terminal\", nothing turned on");
    await Z.end(); Z.stop();
  }
}

// 9c) the session waits for a person at the terminal and the phone could not tell (v0.30.0)
{
  let n = 0;
  // a session of its own per case: engine + its topic + the lines the phone got there
  const open = async (opts = {}) => {
    const t0 = nextTopic, sid = `s-w${++n}`;
    const X = engine({ sid, info: (S) => ({ state: S.state }), ...opts });
    await X.start();
    await until(() => nextTopic > t0 && /^💬 egret/.test(X.S.status || "")); // the mod has its token
    const topic = nextTopic;
    const got = (text) => sentIn(topic).filter((s) => s.text === text);
    return { X, topic, got, close: async () => { await X.end(); X.stop(); } };
  };
  const TICKS = 500; // the stub's poll timer runs every 100 ms: several polls
  const waiting = { status: "waiting", waitingFor: "permission prompt" }, busy = { status: "busy" };
  const never = new Promise(() => {});
  const ALLOW = { decision: { behavior: "allow" } };
  const perm = (X, result, extra = {}) => X.fire("classic.PermissionRequest", { tool_name: "Bash", tool_input: {}, ...extra }, result);

  // B: a phone message went in and nothing started
  {
    const { X, topic, got, close } = await open();
    say("anyone there?", topic);
    await until(() => X.S.submits.length === 1);
    skip(55000); await sleep(TICKS);
    ok(got(STUCK_SENT).length === 0, "a phone message not started after 55 s → nothing said yet");
    skip(6000);
    const a = await until(() => got(STUCK_SENT)[0]);
    ok(a && !a.disable_notification, "…after 60 s → one line on the phone, with a push");
    skip(120000); await sleep(TICKS);
    ok(got(STUCK_SENT).length === 1, "…only one, however long it stays that way");
    ok(X.S.submits.length === 1, "…and the message is not submitted again");
    const starts = X.S.posts.filter((p) => p.url.endsWith("/chat/progress")).map((p) => JSON.parse(p.body)).filter((b) => b.event === "start");
    ok(starts.length === 1 && starts[0].origin === "background", "…reported as \"background\": it never counts as a person typing (tree mode's auto-reply count)");
    // the dialog is closed: the held message starts by itself, the next ones flow
    await X.turn(X.framed(X.S.submits[0]), { answer: "I am" });
    ok(await until(() => got("I am").length === 1), "…the dialog gone, its turn is reported as usual");
    // started in time, a long turn → nothing
    say("a long job", topic);
    await until(() => X.S.submits.length === 2);
    skip(30000);
    await X.fire("turn.start", { text: X.framed(X.S.submits[1]), turnId: "long" });
    skip(300000); await sleep(TICKS);
    await X.fire("turn.complete", { answer: "long done", durationMs: 1, isAborted: false, turnId: "long", reason: "answer" });
    skip(120000); await sleep(TICKS);
    ok(got(STUCK_SENT).length === 1, "started within 60 s → nothing said, however long the turn runs");
    // a turn started, only its text was not recognized as this message → nothing
    say("odd framing", topic);
    await until(() => X.S.submits.length === 3);
    await X.turn("some other framing entirely");
    skip(61000); await sleep(TICKS);
    ok(got(STUCK_SENT).length === 1, "some turn started since (its text did not match) → nothing said");
    // a command is not a message: one that never comes back (held by a dialog) is given up on as before
    say("!probe:held x", topic);
    await until(() => X.S.runs.at(-1) === "probe:held x");
    skip(61000); await sleep(TICKS);
    ok(got(STUCK_SENT).length === 1, "a !command that starts nothing → not this line");
    await close();
  }

  // A: a permission hook said "allow", the dialog is still open
  {
    const { X, got, close } = await open();
    X.S.state = waiting;
    const r = await perm(X, ALLOW);
    ok(r === ALLOW, "the permission hook's answer goes back exactly as it was");
    skip(3000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 0, "allowed 3 s ago, still waiting → nothing said yet");
    skip(3000);
    const a = await until(() => got(STUCK_ALLOWED)[0]);
    ok(a && !a.disable_notification, "…after 5 s → one line on the phone, with a push");
    skip(60000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 1, "…only one for this dialog");
    // the usual case: the allow worked
    X.S.state = busy; await sleep(TICKS);
    X.S.state = waiting; await perm(X, ALLOW); X.S.state = busy;
    skip(10000); await sleep(TICKS);
    X.S.state = waiting; await sleep(TICKS); // a later wait of another kind, long after
    ok(got(STUCK_ALLOWED).length === 1, "the session went on after the allow → nothing, nor at a later wait nobody allowed");
    // waiting on something else than a permission dialog
    X.S.state = { status: "waiting", waitingFor: "input needed" }; await perm(X, ALLOW);
    skip(10000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 1, "waiting for an answer to a question, not for a permission → nothing");
    X.S.state = busy; await sleep(TICKS);
    // denied / the hook that throws
    X.S.state = waiting; await perm(X, { decision: { behavior: "deny" } });
    const thrown = await perm(X, Promise.reject(new Error("beneath"))).then(() => null, (e) => e.message);
    skip(10000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 1 && thrown === "beneath", "denied, or a hook that failed (its error passed on) → nothing");
    X.S.state = busy; await sleep(TICKS);
    await close();
  }
  // the phone's question still open; the terminal answering first (that hook never settles)
  {
    const { X, got, close } = await open();
    X.S.state = waiting;
    perm(X, never);
    skip(60000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 0, "the phone's question not answered yet → nothing");
    // two dialogs: the first allowed, the second (with a hook of its own) comes up between two polls
    await perm(X, ALLOW);
    skip(10000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 0, "one allowed while another question is still open on the phone → nothing");
    // the open one was answered at the terminal: its next(e) never returns. The next step, all between two
    // polls, brings a second dialog the phone can still answer
    await X.fire("turn.step", { turnId: "t", index: 1 }, { answer: "", toolUses: [], stopReason: "tool_use" });
    let answer; perm(X, new Promise((r) => { answer = r; }));
    skip(10000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 0, "…the next step's dialog, still open on the phone → nothing");
    answer(ALLOW); await sleep(20);
    skip(6000);
    ok(await until(() => got(STUCK_ALLOWED).length === 1), "…allowed there and still waiting → said (the hook left behind by the terminal's answer does not hold it back)");
    // another agent's step does not end the main loop's dialog, nor the other way round
    X.S.state = busy; await sleep(TICKS); X.S.state = waiting;
    perm(X, never); perm(X, never, { agent_id: "sub1" });
    await perm(X, ALLOW);
    await X.fire("turn.step", { turnId: "s", index: 1, agentId: "sub1" }, { answer: "", toolUses: [], stopReason: "tool_use" });
    skip(10000); await sleep(TICKS);
    ok(got(STUCK_ALLOWED).length === 1, "a subagent's next step ends only its own dialogs");
    await X.fire("turn.complete", { answer: "", durationMs: 1, isAborted: false, turnId: "t", reason: "answer" });
    ok(await until(() => got(STUCK_ALLOWED).length === 2), "…the main turn's end ends the main loop's");
    // allowed and gone on; before the next poll a dialog without a hook comes up → said, not which one
    X.S.state = busy; await sleep(TICKS); X.S.state = waiting;
    await perm(X, ALLOW);
    skip(6000);
    ok(await until(() => got(STUCK_ALLOWED).length === 3) && !/Bash|第.題/.test(STUCK_ALLOWED), "a second dialog no hook was asked about, right after an allow → said, without naming a dialog");
    await close();
  }
  // /clear while a phone message has not started and an allowed dialog waits: nothing in the new session's topic
  {
    const { X, topic, close } = await open();
    say("left behind", topic);
    await until(() => X.S.submits.length === 1);
    X.S.state = waiting; await perm(X, ALLOW); perm(X, never);
    let late; const old = perm(X, new Promise((r) => { late = r; }), { session_id: X.S.sid });
    const t0 = nextTopic;
    await X.end("clear"); X.S.sid = `s-w${++n}`;
    await until(() => nextTopic > t0 && /^💬 egret/.test(X.S.status || ""));
    skip(61000); await sleep(TICKS);
    ok(nextTopic > t0 && !of("sendMessage").some((s) => s.message_thread_id === nextTopic && [STUCK_SENT, STUCK_ALLOWED].includes(s.text)), "/clear with both pending → neither is said in the new session's topic");
    late(ALLOW); await old; skip(10000); await sleep(TICKS);
    ok(!sentIn(nextTopic).some((s) => s.text === STUCK_ALLOWED), "…nor when the old session's hook answers allow after the switch");
    await perm(X, ALLOW, { session_id: X.S.sid }); skip(6000);
    ok(await until(() => sentIn(nextTopic).some((s) => s.text === STUCK_ALLOWED)), "…the new session's own is (the old one's open hook does not hold it back)");
    await close();
  }
  // /myna:perm off: the real hook script abstains → nothing to say
  {
    const { X, got, close } = await open();
    const off = path.join(tmp, "permission-off"); fs.writeFileSync(off, "off\n");
    const run = (env) => { const r = spawnSync(process.execPath, [path.join(REPO, "scripts", "permission-request.mjs")], { env: { ...process.env, ...GOD_ENV, MYNA_RELAY_URL: "http://127.0.0.1:9", MYNA_PERMISSION_FILE: off, ...env }, input: JSON.stringify({ session_id: "s-perm", tool_name: "Bash", tool_input: { command: "ls" }, cwd: ROOT }), encoding: "utf8" }); return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {}; };
    X.S.state = waiting;
    const r = run({}); await perm(X, r);
    skip(10000); await sleep(TICKS);
    ok(!r.decision && got(STUCK_ALLOWED).length === 0, "/myna:perm off → the hook abstains, nothing said");
    // God mode's own allow counts as one
    const on = path.join(tmp, "godmode-on"); fs.writeFileSync(on, "");
    const g = run({ MYNA_GODMODE_FILE: on }); await perm(X, g);
    skip(6000);
    ok(g.decision?.behavior === "allow" && await until(() => got(STUCK_ALLOWED).length === 1), "God mode's automatic allow, still waiting → said");
    await close();
  }
  // an older CLI: no $.session.info, or an info without state → nothing said, chat as usual
  for (const [what, info] of [["no $.session.info", undefined], ["info() without state", () => ({})], ["info() that throws", () => { throw new Error("no"); }]]) {
    const { X, topic, got, close } = await open({ info });
    await perm(X, ALLOW);
    skip(10000); await sleep(TICKS);
    say("still chatting?", topic);
    const inn = await until(() => X.S.submits.length === 1);
    ok(inn && got(STUCK_ALLOWED).length === 0, `${what} → nothing said, the chat goes on`);
    await X.turn(X.framed(X.S.submits[0] || ""));
    await close();
  }

  // a turn an API error ended
  {
    const { X, got, close } = await open();
    const end = async (answer, reason) => { await X.fire("turn.start", { text: "go", turnId: "e" }); await X.fire("turn.complete", { answer, durationMs: 1, isAborted: reason === "aborted", turnId: "e", reason }); };
    await end("", "error");
    const a = await until(() => got(TURN_ERROR)[0]);
    ok(a && !a.disable_notification, "a turn ended by an API error with no answer → said why, with a push");
    await end("", "answer"); await end("", "aborted"); await end("half an answer", "error"); await end("fine", "answer");
    await until(() => got("fine").length === 1);
    ok(got(TURN_ERROR).length === 1 && got("half an answer").length === 1, "a normal end, an interruption, an answer that is there → as before");
    await close();
  }
}

// 10) no relay / no secret: nothing breaks, the status line says why
{
  const D = engine({ sid: "s-d", env: { RELAY_PORT: "1" } }); await D.start();
  ok(await until(() => /relay 沒有回應/.test(D.S.status || "")), `relay down → status "${D.S.status}"`);
  D.stop();
  const E = engine({ sid: "s-e", env: { MYNA_RELAY_SECRET_FILE: path.join(tmp, "nope") } }); await E.start();
  ok(await until(() => /密鑰/.test(E.S.status || "")), `no relay secret → status "${E.S.status}"`);
  E.stop();
}

await stopRelay(); stub.close(); clearTimeout(watchdog);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n❌ ${failed} check(s) failed` : "\n✅ all chat-mod checks passed");
process.exit(failed ? 1 : 0);
