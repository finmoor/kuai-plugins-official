// node --test plugins/codebuddy-agent/test.js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { Books, unwatch } = require("./jsonl.js");
const { codes } = require("./kuai.js");
const { notifications, plan, requests } = require("./main.js");
const { image, reader, single, subsOf, title, planFile } = require("./records.js");
const sessions = require("./sessions.js");
const { view } = require("./view.js");

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codebuddy-agent-"));
}

const T0 = Date.UTC(2026, 0, 1);
const at = (seconds) => T0 + seconds * 1000;
const user = (id, text, seconds) => ({ id, timestamp: at(seconds), type: "message", role: "user", content: [{ type: "input_text", text }], cwd: "/work/demo" });
const call = (id, callId, name, args, seconds) => ({ id, timestamp: at(seconds), type: "function_call", callId, name, arguments: JSON.stringify(args), providerData: { model: "acme-big" } });
const result = (id, callId, name, status, text, seconds, shown) => ({
  id,
  timestamp: at(seconds),
  type: "function_call_result",
  callId,
  name,
  status,
  output: { type: "text", text },
  ...(shown === undefined ? {} : { providerData: { toolResult: { renderer: { type: "text", value: shown } } } }),
});
const assistant = (id, text, seconds) => ({ id, timestamp: at(seconds), type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }], providerData: { model: "acme-big", usage: { totalTokens: 1200 } } });

function write(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : ""));
  return file;
}

test("录下来的每一屏都认成原来的结果", () => {
  const root = path.join(__dirname, "samples");
  let count = 0;
  for (const version of fs.readdirSync(root)) {
    for (const name of fs.readdirSync(path.join(root, version))) {
      const sample = JSON.parse(fs.readFileSync(path.join(root, version, name), "utf8"));
      assert.deepEqual(view(sample.screen), sample.view, `${version}/${name}`);
      count += 1;
    }
  }
  assert.ok(count > 0);
});

test("确认框的上边滚出去了：不出记号", () => {
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, "samples/2.191.3/ask-box.json"), "utf8"));
  const top = sample.screen.lines.findIndex((line) => line.text.startsWith("╭"));
  sample.screen.lines = sample.screen.lines.slice(top + 1);
  const seen = view(sample.screen);
  assert.deepEqual([seen.screen, seen.ask.state, seen.ask.complete, seen.ask.mark], ["ask", "unknown", false, undefined]);
  assert.deepEqual(seen.ask.choices.map((choice) => [choice.kind, choice.key]), [["allow", "1"], ["session", "2"], ["deny", "3"]]);
});

test("确认框：没见过的第二个「Yes」不当成批准这一次，照原话显示", () => {
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, "samples/2.191.3/ask-box.json"), "utf8"));
  const line = sample.screen.lines.find((one) => one.text.includes("2. Yes, and don't ask again"));
  line.text = line.text.replace("Yes, and don't ask again this session (shift + tab)", "Yes, open the gates".padEnd(51));
  const seen = view(sample.screen).ask.choices.map((choice) => [choice.kind, choice.label]);
  assert.deepEqual(seen.slice(0, 2), [["allow", "Yes"], ["other", "Yes, open the gates"]]);
});

/** 读一次 `file`：同一个 `books` 接着上次的。 */
const books = new Books(reader);
const read = (file, ask = {}) => books.read(file, { mode: "open", ...ask });

test("记录：直接调的工具、REPL 里调的、往后追只给变了的", async () => {
  const file = write(path.join(scratch(), "s1.jsonl"), [
    user("u0", '<system-reminder data-role="command-caveat">Caveat</system-reminder>', 0),
    user("u00", "<command-name>/model</command-name>", 0),
    user("u1", "跑一下", 1),
    { id: "r1", timestamp: at(2), type: "reasoning", content: [], rawContent: [{ type: "reasoning_text", text: "想一想" }], providerData: { model: "acme-big" } },
    call("c1", "k1", "Bash", { command: "echo hi", description: "say hi" }, 2),
  ]);
  const first = await read(file);
  // 程序里运行的命令不算人说的话
  assert.deepEqual(first.items.map((item) => [item.kind, item.status]), [["user", "done"], ["reasoning", "done"], ["command", "running"]]);
  assert.deepEqual([first.open_turn, first.info.model], [true, "acme-big"]);

  fs.appendFileSync(file, [
    result("x1", "k1", "Bash", "completed", "Stdout: hi\nExit Code: 0", 3, "\u001b[38;2;1;2;3mhi\u001b[39m"),
    call("c2", "k2", "REPL", { code: 'return await Write({ file_path: "note.txt", content: "hello" });', description: "write it" }, 4),
    result("x2", "k2", "REPL", "completed", JSON.stringify({ result: "Successfully created", stdout: "", stderr: "" }), 5),
    call("c3", "k3", "REPL", { code: "const a = await Read({file_path: 'a'}); return a.length;", description: "count" }, 6),
    result("x3", "k3", "REPL", "completed", JSON.stringify({ result: { stdout: "12\n", stderr: "" }, stdout: "", stderr: "" }), 7),
    assistant("a1", "好了", 8),
    { id: "m1", timestamp: at(9), type: "turn-metrics", durationMs: 8000 },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const more = await read(file, { mode: "tail", gen: first.gen, tail: first.tail });
  assert.deepEqual(more.items.map((item) => [item.kind, item.rev]), [["command", 2], ["edit", 1], ["tool", 1], ["assistant", 1], ["turn", 1]]);
  // 程序自己画的那段字去掉颜色
  assert.deepEqual([more.items[0].output, more.items[0].status], ["hi", "done"]);
  assert.deepEqual([more.items[1].files[0].path, more.items[1].files[0].op, more.items[1].output], ["note.txt", "add", "Successfully created"]);
  // 调了几个工具的 REPL：照原样出，标题是它的说明
  assert.deepEqual([more.items[2].name, more.items[2].target, more.items[2].output], ["REPL", "count", "12"]);
  assert.deepEqual([more.items[4].stop, more.items[4].ms, more.open_turn], ["done", 8000, false]);
  assert.equal(title(file), "跑一下");
});

test("记录：话里写着 `@文件` 的，夹着的文件内容不算人说的", async () => {
  const hint = (text) => ({ type: "input_text", text: `\n<system-reminder data-role="tool-hint">${text}</system-reminder>` });
  const entry = user("u1", "", 1);
  entry.content = [hint("Called the Read tool"), hint('Result: "x\n"'), { type: "input_text", text: "看看 @a.txt " }];
  const made = await read(write(path.join(scratch(), "s1.jsonl"), [entry, assistant("a1", "好", 2)]));
  assert.deepEqual(made.items.map((item) => [item.kind, item.text]), [["user", "看看 @a.txt"], ["assistant", "好"]]);
});

test("记录：附的图、看的图、工具截的图", async () => {
  const dir = scratch();
  const put = (name) => {
    fs.writeFileSync(path.join(dir, name), name);
    return path.join(dir, name);
  };
  const ref = (name, mime = "image/png") => ({ type: "image_blob_ref", blob_id: "0", mime, size: 5, blob_path: put(name) });
  const asked = user("u1", "[Image #1] 看图 [Image #2]", 1);
  asked.content.push(ref("a.png"), { type: "input_image", image: ref("b.jpg", "image/jpeg") });
  const only = user("u2", "[Image #1]", 6);
  only.content.push(ref("e.png"));
  const file = write(path.join(dir, "s1.jsonl"), [
    asked,
    call("c1", "k1", "ViewImage", { image_path: put("c.png"), query: "什么颜色" }, 2),
    result("x1", "k1", "ViewImage", "completed", "蓝的", 3),
    call("c2", "k2", "ViewImage", { image_path: path.join(dir, "没有.png"), query: "" }, 4),
    call("c3", "k3", "mcp__fake__shot", {}, 4),
    result("x3", "k3", "mcp__fake__shot", "completed", JSON.stringify([{ type: "text", text: "took a screenshot" }, ref("d.png")]), 5),
    only,
  ]);
  const { items } = await read(file);
  const [first, looked, gone, shot, , last] = items;
  assert.deepEqual([first.text, first.images.map((one) => one.mime)], ["看图", ["image/png", "image/jpeg"]]);
  assert.deepEqual([looked.images.length, looked.output, gone.images], [1, "蓝的", undefined]);
  assert.deepEqual([shot.output, shot.images.length, last.text, last.images.length], ["took a screenshot", 1, "", 1]);
  const got = [...first.images, ...looked.images, ...shot.images].map(({ id }) => Buffer.from(image(file, id).data, "base64").toString());
  assert.deepEqual(got, ["a.png", "b.jpg", "c.png", "d.png"]);
  for (const id of ["u1#2", "nope#0", "u1", "../x#0"]) assert.equal(image(file, id), null);
});

test("记录：改了哪几行，末尾的换行不另算一行", async () => {
  const made = await read(write(path.join(scratch(), "s1.jsonl"), [
    user("u1", "写", 1),
    call("c1", "k1", "Write", { file_path: "a.txt", content: "一\n二\n" }, 2),
    call("c2", "k2", "Edit", { file_path: "a.txt", old_string: "二\n", new_string: "" }, 3),
    call("c3", "k3", "WebFetch", { url: "https://example.com/a", prompt: "Summarize it" }, 4),
  ]));
  const [, wrote, cut, fetched] = made.items;
  assert.deepEqual([wrote.files[0].hunks[0].lines, wrote.files[0].added], [["+一", "+二"], 2]);
  assert.deepEqual([cut.files[0].hunks[0].lines, cut.files[0].added, cut.files[0].removed], [["-二"], 0, 1]);
  // 批准框里不写网址，靠说明对上是哪一条
  assert.deepEqual([fetched.target, fetched.detail], ["https://example.com/a", "Summarize it"]);
});

test("计划写在哪个文件：记录里最近一次写进计划目录的", () => {
  const dir = path.join(scratch(), "plans");
  const [old, now] = [path.join(dir, "old.md"), path.join(dir, "now.md")];
  const file = write(path.join(scratch(), "s1.jsonl"), [
    call("c1", "k1", "Write", { file_path: old, content: "# 旧的" }, 1),
    call("c2", "k2", "REPL", { code: `return await Write(${JSON.stringify({ file_path: now, content: "# 新的" })});` }, 2),
    call("c3", "k3", "Write", { file_path: path.join(dir, "..", "plans.md"), content: "别处的 plans" }, 3),
  ]);
  assert.equal(planFile(file, dir), now);
  assert.equal(planFile(path.join(dir, "missing.jsonl"), dir), "");
});

/** 结果里各工具自己的那一份：`providerData.toolResult`。 */
const outcome = (id, callId, name, text, toolResult, seconds, status = "completed") => ({ ...result(id, callId, name, status, text, seconds), providerData: { toolResult } });
const broken = (id, error, seconds) => ({ id, timestamp: at(seconds), type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: error.message }], providerData: { skipRun: true, error: { code: 0, isNetworkError: false, networkErrorAutoRetry: false, isStreamTimeout: false, ...error } } });

test("记录：按了停止、出了错的，这一轮就停下，不当成程序说的话", async () => {
  const stopped = await read(write(path.join(scratch(), "s1.jsonl"), [user("u1", "说长一点", 1), { ...assistant("a1", "说到一半", 2), status: "incomplete" }, broken("x1", { message: "Interrupted by user" }, 3)]));
  assert.deepEqual([stopped.items.map((item) => item.kind), stopped.items[2].stop, stopped.open_turn], [["user", "assistant", "turn"], "interrupted", false]);
  const faults = [
    [{ status: 401, message: "401 bad key" }, "auth", "auth"],
    [{ status: 429, message: "429 too many" }, "rate_limited", "error"],
    [{ status: 429, code: 14018, message: "429 usage exhausted" }, "limit", "limit"],
    [{ status: 400, code: 11115, message: "400 no" }, "context_full", "error"],
    [{ status: 529, message: "529 overloaded" }, "overloaded", "error"],
    [{ status: 500, message: "500 oops" }, "server", "error"],
    [{ message: "socket hang up", isNetworkError: true }, "network", "error"],
    [{ status: 400, message: "400 no" }, undefined, "error"],
  ];
  for (const [error, fail, stop] of faults) {
    const made = await read(write(path.join(scratch(), "s1.jsonl"), [user("u1", "试", 1), broken("x1", error, 2)]));
    assert.deepEqual([made.items[1].kind, made.items[1].text, made.items[1].fail, made.items[2].stop, made.open_turn], ["error", error.message, fail, stop, false]);
  }
  // 程序自己会再试的，还在这一轮里
  const again = await read(write(path.join(scratch(), "s1.jsonl"), [user("u1", "试", 1), broken("x1", { message: "socket hang up", isNetworkError: true, networkErrorAutoRetry: true }, 2)]));
  assert.deepEqual([again.items.length, again.open_turn], [1, true]);
});

test("记录：干活时插进来的一句还算这一轮", async () => {
  const made = await read(write(path.join(scratch(), "s1.jsonl"), [
    user("u1", "做两步", 1),
    call("c1", "k1", "Bash", { command: "npm test" }, 2),
    outcome("r1", "k1", "Bash", "Stdout: ok", { renderer: { type: "text", value: "ok" }, rawResponse: { exitCode: 0 } }, 3),
    { ...user("u2", "插一句", 4), providerData: { startsNewUserRequest: false } },
    assistant("a1", "做完了", 5),
    { id: "m1", timestamp: at(6), type: "turn-metrics", durationMs: 5000 },
  ]));
  assert.deepEqual(made.items.map((item) => [item.kind, item.turn]), [["user", 1], ["command", 1], ["user", 1], ["assistant", 1], ["turn", 1]]);
});

test("记录：人用 ! 运行的命令自成一轮，干活时运行的算这一轮", async () => {
  const typed = (id, command, seconds) => user(id, `<bash-input>${command}</bash-input>`, seconds);
  const printed = (id, out, err, seconds) => user(id, `<bash-stdout>${out}</bash-stdout><bash-stderr>${err}</bash-stderr>`, seconds);
  const file = write(path.join(scratch(), "typed.jsonl"), [
    user("m0", '<system-reminder data-role="command-caveat">Caveat: …</system-reminder>', 1),
    typed("m1", "echo '<a>'", 1),
    printed("m2", "<a>\n", "warn\n", 3),
    user("m3", "看看", 4),
    call("c1", "k1", "Bash", { command: "npm test" }, 5),
    typed("m4", "ls", 6),
    printed("m5", "", "", 7),
    result("r1", "k1", "Bash", "completed", "ok", 8),
    typed("m6", "sleep 9", 9),
  ]);
  const { items, open_turn } = await read(file);
  const shown = items.map(({ turn, kind, status, text, command, output }) => [turn, kind, status, text ?? command, output]);
  assert.deepEqual(shown, [
    [1, "user", "done", "!echo '<a>'", undefined],
    [1, "command", "done", "echo '<a>'", "<a>\nwarn"],
    [1, "turn", "done", undefined, undefined],
    [2, "user", "done", "看看", undefined],
    [2, "command", "done", "npm test", "ok"],
    [2, "user", "done", "!ls", undefined],
    [2, "command", "done", "ls", ""],
    [2, "user", "done", "!sleep 9", undefined],
    [2, "command", "running", "sleep 9", ""],
  ]);
  assert.equal(open_turn, true);
  assert.equal(title(file), "!echo '<a>'");
});

test("记录：压缩了对话，程序补的两段不当成人说的", async () => {
  const inside = (id, text, more, seconds) => ({ ...user(id, text, seconds), providerData: { isCompactInternal: true, ...more } });
  const made = await read(write(path.join(scratch(), "s1.jsonl"), [
    user("u1", "接着改", 1),
    inside("p1", "<conversation_history_summary>\n…\n</conversation_history_summary>", { isSummary: true }, 2),
    inside("p2", "Please continue with the conversation", { isCompactContinue: true }, 3),
    assistant("a1", "好", 4),
  ]));
  assert.deepEqual(made.items.map((item) => [item.kind, item.text]), [["user", "接着改"], ["notice", "对话已压缩"], ["assistant", "好"]]);
});

test("记录：待办清单几次改动并成一条，中间干了别的就另起一条", async () => {
  const todos = (...states) => ({ rawResponse: { todos: states.map((status, index) => ({ id: String(index + 1), content: `第 ${index + 1} 步`, status })) } });
  const made = await read(write(path.join(scratch(), "s1.jsonl"), [
    user("u1", "做", 1),
    call("c1", "k1", "TaskCreate", { subject: "第 1 步" }, 2),
    outcome("r1", "k1", "TaskCreate", "Task #1 created", todos("pending"), 3),
    call("c2", "k2", "TaskUpdate", { taskId: "1", status: "in_progress" }, 4),
    outcome("r2", "k2", "TaskUpdate", "Updated", todos("in_progress"), 5),
    call("c3", "k3", "Bash", { command: "npm test" }, 6),
    outcome("r3", "k3", "Bash", "Stdout: ok", { rawResponse: { exitCode: 3, is_error: true }, renderer: { type: "text", value: "(No content)" } }, 7),
    call("c4", "k4", "TaskUpdate", { taskId: "1", status: "completed" }, 8),
    outcome("r4", "k4", "TaskUpdate", "Updated", todos("completed", "pending"), 9),
    call("c5", "k5", "TaskUpdate", { taskId: "9" }, 10),
    outcome("r5", "k5", "TaskUpdate", "<tool_use_error>No such task</tool_use_error>", {}, 11, "incomplete"),
  ]));
  assert.deepEqual(made.items.map((item) => item.kind), ["user", "todo", "command", "todo", "tool"]);
  assert.deepEqual(made.items[1].todos, [{ text: "第 1 步", state: "active" }]);
  assert.deepEqual([made.items[2].exit, made.items[2].status, made.items[2].output], [3, "failed", ""]);
  assert.deepEqual(made.items[3].todos.map((one) => one.state), ["done", "pending"]);
  assert.deepEqual([made.items[4].name, made.items[4].status, made.items[4].output], ["TaskUpdate", "failed", "No such task"]);
});

test("记录：各种工具的结果只留给人看的", async () => {
  const shown = async (name, args, text, toolResult) => (await read(write(path.join(scratch(), "s1.jsonl"), [user("u1", "做", 1), call("c1", "k1", name, args, 2), outcome("r1", "k1", name, text, toolResult, 3)]))).items[1];
  const files = await shown("Glob", { pattern: "*.txt" }, '["a.txt","b.txt"]', { renderer: { type: "list" }, content: ["a.txt", "b.txt"] });
  assert.deepEqual([files.class, files.target, files.output], ["list", "*.txt", "a.txt\nb.txt"]);
  assert.equal((await shown("Read", { file_path: "a.txt" }, '   1→x\n<system-reminder data-role="tool-hint">Read lines 1-1.</system-reminder>', { renderer: { type: "code" } })).output, "   1→x");
  const moved = await shown("PowerShell", { command: "npm run dev" }, "Status: Running in background with task_id: a1", { backgroundTask: { taskId: "a1" }, renderer: { type: "text", value: "Command moved to background." } });
  assert.deepEqual([moved.kind, moved.background, moved.output], ["command", true, ""]);
  const mcp = await shown("DeferExecuteTool", { toolName: "mcp__db__drop_rows", params: { table: "users" } }, "ok", { content: "ok" });
  assert.deepEqual([mcp.class, mcp.name, mcp.target, JSON.parse(mcp.input)], ["mcp", "mcp__db__drop_rows", "db · drop_rows", { table: "users" }]);
  const asked = await shown("AskUserQuestion", { questions: [{ question: "用哪个数据库？" }] }, " · 用哪个数据库？ → SQLite", { renderer: { type: "text" } });
  assert.deepEqual([asked.target, asked.input], ["用哪个数据库？", undefined]);
});

test("记录：计划是写进文件的那份，拒绝了的也在", async () => {
  const file = "/home/me/.codebuddy/plans/quiet-river.md";
  const made = await read(write(path.join(scratch(), "s1.jsonl"), [
    user("u1", "先规划", 1),
    call("c1", "k1", "Write", { file_path: file, content: "# 计划\n1. 先改接口\n" }, 2),
    call("c2", "k2", "Edit", { file_path: file, old_string: "先改接口", new_string: "先补测试" }, 3),
    call("c3", "k3", "ExitPlanMode", {}, 4),
    outcome("r3", "k3", "ExitPlanMode", "The user doesn't want to proceed with this plan yet.", {}, 5, "incomplete"),
  ]));
  const plan = made.items.find((item) => item.kind === "plan");
  assert.deepEqual([plan.text, plan.status, made.open_turn], ["# 计划\n1. 先补测试\n", "declined", false]);
});

test("记录：子代理做的几步从它自己的记录里取", async () => {
  const dir = scratch();
  const own = (id, callId, name, args, seconds) => call(id, callId, name, args, seconds);
  write(path.join(dir, "s1", "subagents", "agent-1.jsonl"), [user("v1", "看目录", 2), own("d1", "j1", "Glob", { pattern: "*.txt" }, 3), result("e1", "j1", "Glob", "completed", "[]", 4), own("d2", "j2", "Bash", { command: "npm test\nnpm run lint" }, 5)]);
  const made = await read(write(path.join(dir, "s1.jsonl"), [
    user("u1", "派一个去看", 1),
    call("c1", "k1", "Agent", { description: "看目录", subagent_type: "general-purpose" }, 2),
    outcome("r1", "k1", "Agent", "看完了\n\n[Agent ID: agent-1]", { subAgent: { sessionId: "agent-1" }, renderer: { type: "text" } }, 6),
  ]));
  const { sub, output, target } = made.items[1];
  assert.deepEqual([target, output, sub.total], ["看目录", "看完了", 2]);
  assert.deepEqual(sub.steps.map((step) => [step.kind, step.status, step.command ?? step.target]), [["tool", "done", "*.txt"], ["command", "running", "npm test"]]);
});

/** 模型答的一句：`finish` 是停在哪（`stop`、`tool_calls`）。 */
const reply = (id, text, seconds, finish = "stop") => {
  const entry = assistant(id, text, seconds);
  return { ...entry, providerData: { ...entry.providerData, rawUsage: { model_calls: [{ finish_reason: finish }] } } };
};
const letter = (from, text) => `<teammate-message teammate_id="${from}" summary="一句 > 总结">\n${text}\n</teammate-message>`;
const settled = (words, more = "") => letter("system", `[Framework Auto-Notification]\nTeammate "helper-1" ${words}.\nTask: 查改动\nDuration: 9s${more}`);

test("记录：派到后台的子代理，回的话写成那一步的结果，做完了不再列", async () => {
  const dir = scratch();
  const file = path.join(dir, "s1.jsonl");
  const spawned = {
    ...result("c1", "j1", "Agent", "completed", "Spawned successfully.\nname: helper-1", 3),
    providerData: {
      arguments: JSON.stringify({ description: "查改动" }),
      toolResult: { renderer: { type: "team-member-spawned", value: "{}" }, subAgent: { sessionId: "agent-1", descriptor: { mode: "background", agentNickname: "helper-1", description: "查改动" } } },
    },
  };
  const own = path.join(dir, "s1", "subagents", "agent-1.jsonl");
  write(own, [
    { ...user("v1", "", 3), content: [{ type: "input_text", text: "<system-reminder data-role=\"team-context\">\n规矩\n</system-reminder>" }, { type: "input_text", text: letter("team-lead", "看看改了什么") }] },
    call("d1", "k1", "Bash", { command: "git diff" }, 4),
    result("e1", "k1", "Bash", "completed", "", 5, "两处"),
    call("d2", "k2", "SendMessage", { type: "message", recipient: "team-lead", summary: "查完了", content: "改了两处" }, 6),
    result("e2", "k2", "SendMessage", "completed", '{"success":true}', 6),
    reply("f1", "好了", 7),
  ]);
  const metrics = (id, seconds, more = {}) => ({ id, timestamp: at(seconds), type: "turn-metrics", durationMs: 1000, ...more });
  const head = [user("a1", "派一个", 1), call("b1", "j1", "Agent", { description: "查改动", subagent_type: "general", run_in_background: true }, 2), spawned, reply("g1", "派了", 4), metrics("m1", 4)];
  const books = new Books(reader);
  const read = async (entries) => {
    write(file, entries);
    const got = await books.read(file, { mode: "open", at: { session: "没有" } });
    return { ...got, subs: subsOf(file, books.books.get(file).items) };
  };
  try {
    const first = await read(head);
    assert.deepEqual(first.subs.map(({ last, ...one }) => [one, last > 0]), [[{ id: "agent-1", title: "查改动", at: at(3), steps: 1 }, true]]);
    const step = (got) => got.items.find((item) => item.id === "b1");
    assert.deepEqual([step(first).output, step(first).status, step(first).sub.id, step(first).sub.steps.map((one) => one.command)], ["", "done", "agent-1", ["git diff"]]);

    // 停着的时候来的：不当成人说的，叫起来接着答的自成一轮、答完就停
    const told = [...head, user("h1", letter("helper-1", "改了两处"), 8), reply("g2", "它说改了两处", 9)];
    const second = await read(told);
    assert.equal(step(second).output, "改了两处");
    assert.deepEqual(second.items.slice(-2).map((item) => [item.kind, item.turn, item.text ?? item.stop]), [["assistant", 2, "它说改了两处"], ["turn", 2, "done"]]);
    assert.deepEqual([second.open_turn, second.subs.length], [false, 1]);
    // 商量关掉的那种给程序看的不算
    const third = await read([...told, user("h2", `${settled("completed successfully")}\n\n${letter("helper-1", '{"type":"idle_notification"}')}`, 10)]);
    assert.deepEqual([third.items.length, step(third).status, third.subs], [second.items.length, "done", []]);
    const failed = await read([...told, user("h2", settled("failed", "\nError: 额度用完了"), 10)]);
    assert.deepEqual([step(failed).status, step(failed).output, failed.subs], ["failed", "改了两处\n\n额度用完了", []]);
    // 又给它派了活
    const again = await read([...told, user("h2", settled("completed successfully"), 10), call("i1", "j9", "SendMessage", { recipient: "helper-1", content: "再看看" }, 11), result("i2", "j9", "SendMessage", "completed", "{}", 12)]);
    assert.equal(again.subs.length, 1);
    // 不知道是谁的
    const stray = await read([user("a1", "你好", 1), reply("g1", "好", 2), metrics("m1", 2), user("h1", letter("别人", "在吗"), 3), user("h2", settled("was stopped"), 4)]);
    assert.deepEqual(stray.items.filter((item) => item.kind === "notice").map((item) => item.text), ["别人：在吗", 'Teammate "helper-1" was stopped.']);
    assert.deepEqual(stray.items.filter((item) => item.kind === "user").length, 1);

    // 它自己的对话：派它的话当成人说的，回派它的话当成回答
    const inner = await books.read(own, { mode: "open" }, false);
    assert.deepEqual(inner.items.map((item) => [item.kind, item.text ?? item.output ?? item.stop]), [["user", "看看改了什么"], ["command", "两处"], ["assistant", "改了两处"], ["assistant", "好了"], ["turn", "done"]]);
    assert.equal(inner.open_turn, false);
  } finally {
    notifications["session.close"]({ at: { session: "没有" } });
    unwatch("没有");
  }
});

test("记录：后台命令的结果写回起它的那一步，不当成人说的", async () => {
  const file = path.join(scratch(), "s1.jsonl");
  const told = (callId, status, summary) => ({
    ...user("n1", `<task-notification>\n<task-id>x1</task-id>\n<tool-use-id>${callId}</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>\n\nUse the TaskOutput tool`, 9),
    providerData: { isMeta: true },
  });
  const running = { ...result("c1", "j1", "Bash", "completed", "Status: Running in background", 3), providerData: { toolResult: { backgroundTask: { status: "running", taskId: "x1" } } } };
  const head = [user("a1", "跑一下", 1), call("b1", "j1", "Bash", { command: "npm test", run_in_background: true }, 2), running];
  // 命令先跑完，这一轮还没完
  const over = { id: "m9", timestamp: at(8), type: "turn-metrics", durationMs: 6000, source: "background-task", taskStatus: "failed" };
  const read = async (...more) => new Books(reader).read(write(file, [...head, over, ...more]), { mode: "open" }, false);
  const failed = await read(told("j1", "failed", "Background command &quot;npm test&quot; failed with exit code 3"));
  assert.deepEqual(failed.items.map((item) => [item.kind, item.status, item.exit]), [["user", "done", undefined], ["command", "failed", 3]]);
  assert.equal(failed.open_turn, true);
  const [, done] = (await read(told("j1", "completed", "Background command &quot;npm test&quot; completed (exit code 0)"))).items;
  assert.deepEqual([done.status, done.exit], ["done", 0]);
  assert.equal((await read(told("j1", "killed", "Background command was stopped"))).items[1].status, "stopped");
  // 起它的那一步找不到了
  const stray = await read(told("别的", "completed", "Background command &quot;a &lt; b&quot; completed (exit code 0)"));
  assert.deepEqual(stray.items.slice(2).map((item) => [item.kind, item.text]), [["notice", 'Background command "a < b" completed (exit code 0)']]);
  assert.equal(title(file), "跑一下");
});

test("有话排着：在跑命令的转到后台，别的按两下 Esc；排得多了照样认得在干活", () => {
  const sample = () => JSON.parse(fs.readFileSync(path.join(__dirname, "samples/2.191.3/busy-queued.json"), "utf8")).screen;
  const seen = (from, to) => {
    const screen = sample();
    for (const line of screen.lines) line.text = line.text.replace(from, to);
    const { busy, push, progress } = view(screen);
    return [busy, push, progress?.secs];
  };
  assert.deepEqual(seen("", ""), ["yes", "ctrl+b", 5]);
  // 刚开始跑，还没写能转到后台
  assert.deepEqual(seen("(ctrl+b to background execution)", ""), ["yes", "ctrl+b", 5]);
  assert.deepEqual(seen(/\(ctrl\+b to background execution\)| · running Bash/, ""), ["yes", "esc esc", 5]);
  // 没有排着的
  assert.deepEqual(seen("Messages to be submitted", "x"), ["yes", undefined, 5]);
});

test("记录：人拒绝了一次调用，这一轮就停下", async () => {
  const made = await read(write(path.join(scratch(), "s1.jsonl"), [
    user("u1", "删掉它", 1),
    call("c1", "k1", "Bash", { command: "rm -rf x" }, 2),
    result("x1", "k1", "Bash", "incomplete", "The user declined this tool use. The tool use was rejected", 3),
    { id: "t1", timestamp: at(4), type: "ai-title", aiTitle: "Remove x" },
  ]));
  assert.deepEqual(made.items.map((item) => [item.kind, item.status]), [["user", "done"], ["command", "declined"], ["turn", "done"]]);
  assert.deepEqual([made.items[2].stop, made.open_turn, made.items[1].output], ["interrupted", false, ""]);
});

test("REPL 的代码只调一个工具时读出工具名和参数", () => {
  assert.deepEqual(single('return await Bash({ command: "echo hi" });'), { name: "Bash", args: { command: "echo hi" } });
  assert.equal(single("const a = await Read({file_path: 'a'}); return a;"), null);
  // 字符串里有像键的写法：读不出就不拆
  assert.equal(single('return await Bash({ command: "echo a, b: c" });'), null);
});

test("会话存在哪、这次运行连着哪个", () => {
  const home = scratch();
  const env = { CODEBUDDY_CONFIG_DIR: home };
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const dir = path.join(home, "projects", process.platform === "win32" ? "C-work-demo" : "work-demo");
  assert.equal(sessions.sessionDir(cwd, env), dir);
  // 已经有的目录照它（程序自己起的名字，大小写、符号可以不一样）
  const real = path.join(home, "projects", process.platform === "win32" ? "c-work-demo" : "-work-demo");
  const started = at(100);
  write(path.join(real, "old.jsonl"), [user("u1", "以前的", 1)]);
  fs.utimesSync(path.join(real, "old.jsonl"), new Date(at(2)), new Date(at(2)));
  assert.equal(sessions.sessionDir(cwd, env), real);

  const run = { cwd, argv: ["codebuddy"], env, pid: 4242, started, fresh: 0 };
  // 以前的对话不是这次运行的
  assert.equal(sessions.locate(run), null);
  // 启动时指定了会话号：认得；文件在不在都算
  const named = { ...run, argv: ["codebuddy", "--session-id", "mine"] };
  assert.deepEqual(sessions.locate(named), { file: "", id: "mine", sure: true });
  const mine = write(path.join(real, "mine.jsonl"), []);
  assert.deepEqual(sessions.locate(named), { file: mine, id: "mine", sure: true });
  // 进程登记的会话号比参数里的准
  write(path.join(real, "kept.jsonl"), [{ ...user("u1", "接着说", 101), cwd }]);
  write(path.join(home, "sessions", "4242.json"), [{ pid: 4242, sessionId: "kept" }]);
  assert.equal(sessions.locate(named).id, "kept");
  // 旧版本登记的不是会话号
  write(path.join(home, "sessions", "4242.json"), [{ pid: 4242, sessionId: "interactive-4242" }]);
  assert.equal(sessions.locate(named).id, "mine");
  // 在程序里新开了对话：新建的那个；别的进程登记着的不算
  write(mine, [{ ...user("u1", "先说一句", 102), cwd }]);
  const next = write(path.join(real, "next.jsonl"), [{ ...user("u1", "<command-name>/clear</command-name>", 200), cwd }]);
  write(path.join(real, "theirs.jsonl"), [{ ...user("u1", "别人的", 201), cwd }]);
  write(path.join(home, "sessions", "77.json"), [{ pid: 77, sessionId: "theirs" }]);
  assert.deepEqual(sessions.locate({ ...named, fresh: at(201) }), { file: next, id: "next", sure: true });
});

test("列出对话：没说过话的不列，凑够一页接着往后", async () => {
  const env = { CODEBUDDY_CONFIG_DIR: scratch() };
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const dir = sessions.sessionDir(cwd, env);
  for (const [name, text] of [["d", "丁"], ["c", "<command-name>/model</command-name>"], ["b", "乙"], ["a", ""]]) {
    const file = write(path.join(dir, `${name}.jsonl`), text ? [{ ...user("u1", text, 1), cwd }] : []);
    fs.utimesSync(file, new Date(at(name.charCodeAt(0))), new Date(at(name.charCodeAt(0))));
  }
  const page = (after) => requests["sessions.list"]({ ctx: { cwd, env, program: "codebuddy" }, limit: 1, after });
  const first = page();
  assert.deepEqual(first.sessions.map((one) => one.title), ["丁"]);
  const second = page(first.next);
  assert.deepEqual(second.sessions.map((one) => one.title), ["乙"]);
  assert.deepEqual(page(second.next), { sessions: [] });
});

test("在存着的全部对话里找字：几套配置存在同一处的只看一遍", async () => {
  const home = scratch();
  const file = write(path.join(home, "projects", "work-demo", "s1.jsonl"), [user("u1", "失败要重试", 1), assistant("a1", "加了 Retry", 2)]);
  write(path.join(home, "projects", "work-other", "s2.jsonl"), [user("u1", "看看", 1), call("c1", "c1", "Bash", { command: "grep 重试" }, 2)]);
  const other = path.join(scratch(), "again");
  fs.symlinkSync(home, other, "junction");
  const ctxs = [{ env: { CODEBUDDY_CONFIG_DIR: home }, program: "codebuddy" }, { env: { CODEBUDDY_CONFIG_DIR: other }, program: "codebuddy" }];
  const find = (query) => requests["sessions.search"]({ ctxs, query, limit: 10, ms: 60000 });
  const { sessions: found } = await find("重试");
  assert.deepEqual(found.map(({ ref, title }) => [ref, title]), [
    [{ program: "codebuddy", conversation: "s1", origin: { config_dir: home, cwd: "/work/demo" }, records: { file, dir: path.dirname(file) } }, "失败要重试"],
  ]);
  assert.deepEqual(found[0].hits, [{ item: "u1", role: "user", text: "失败要重试" }]);
  assert.equal((await find("retry")).sessions[0].hits[0].role, "assistant");
});

test("预设用了另一套配置：没在跑的对话照那一套找", async () => {
  const home = scratch();
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const env = { CODEBUDDY_CONFIG_DIR: home };
  const file = write(path.join(sessions.sessionDir(cwd, env), "s9.jsonl"), [{ ...user("u1", "在另一套里", 1), cwd }]);
  const { origin } = requests["config.resolve"]({ ctx: { cwd, env } });
  assert.deepEqual(origin, { config_dir: home, cwd });
  const ref = { conversation: "s9", origin };
  assert.equal(requests["handoff.path"]({ ref }).path, file);
  assert.equal((await requests["records.read"]({ ref, mode: "open" })).items[0].text, "在另一套里");
});

test("在同一个终端里退出再启动：上一次的关闭晚到，不动新的", async () => {
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const env = { CODEBUDDY_CONFIG_DIR: scratch() };
  const dir = sessions.sessionDir(cwd, env);
  write(path.join(dir, "one.jsonl"), [{ ...user("u1", "第一次", 1), cwd }]);
  write(path.join(dir, "two.jsonl"), [{ ...user("u1", "第二次", 2), cwd }]);
  const at = (run) => ({ session: "t1", run, bind: 1, serve: 1 });
  const open = (run, id) => requests["session.open"]({ at: at(run), group: "session", ctx: { cwd, env }, argv: ["codebuddy", "--session-id", id] });
  const read = async (run) => (await requests["records.read"]({ at: at(run), mode: "open" })).items[0].text;
  open(1, "one");
  assert.equal(await read(1), "第一次");
  open(2, "two");
  notifications["session.close"]({ at: at(1), group: "session" });
  assert.equal(await read(2), "第二次");
  // 过期的、关了的都回「过期」
  const stale = { code: codes.STALE };
  await assert.rejects(read(1), stale);
  open(1, "one");
  assert.equal(await read(2), "第二次");
  notifications["session.close"]({ at: at(2), group: "session" });
  await assert.rejects(read(2), stale);
});

test("启动、恢复的参数表", () => {
  const made = plan({ ctx: { argv: [] }, options: { model: "acme-big", effort: "low", mode: "edits", speed: "fast" } }, false);
  assert.deepEqual(made.argv.slice(0, 2), ["codebuddy", "--session-id"]);
  assert.equal(made.conversation, made.argv[2]);
  assert.deepEqual(made.argv.slice(3), ["--model", "acme-big", "--effort", "low", "--permission-mode", "acceptEdits"]);
  assert.deepEqual(made.with_prompt.argv.slice(-2), ["--", "{prompt}"]);
  assert.deepEqual(made.refused.map((one) => one.option), ["speed"]);

  const back = plan({ ctx: { argv: ["codebuddy", "--verbose"] }, ref: { conversation: "s9" } }, true);
  assert.deepEqual(back.argv, ["codebuddy", "--verbose", "--resume", "s9"]);
  assert.equal(back.conversation, "s9");
});

test("在运行环境里起：指定会话号，带上配置目录；命令里写着接哪个对话的不再指定", () => {
  const dir = path.join(scratch(), "own");
  const ask = { ctx: { cwd: "/work/demo", env: { CODEBUDDY_CONFIG_DIR: dir } }, runner: { key: "k1", cwd: "/work/demo" } };
  const fresh = plan({ ...ask, conversation: "c1" }, false);
  assert.deepEqual([fresh.argv, fresh.conversation], [["codebuddy", "--session-id", "c1"], "c1"]);
  assert.deepEqual(fresh.mounts, [{ path: dir, mode: "rw", kind: "config" }]);
  assert.ok(fs.existsSync(dir));
  const again = plan({ ...ask, ctx: { ...ask.ctx, argv: ["codebuddy", "--continue"] } }, false);
  assert.deepEqual([again.argv, again.conversation], [["codebuddy", "--continue"], undefined]);
  assert.equal(plan({ ctx: ask.ctx }, false).mounts, undefined);
});
