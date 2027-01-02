// node --test plugins/antigravity-agent/test.js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { stand } = require("../../sdk/stand.js");
const { Books } = require("./jsonl.js");
const { codes } = require("./kuai.js");
const { notifications, plan, requests } = require("./main.js");
const models = require("./models.js");
const { reader } = require("./records.js");
const { stopped, view } = require("./view.js");

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-agent-"));

const SAMPLES = path.join(__dirname, "samples");
const sample = (name, version = "1.6.4") => JSON.parse(fs.readFileSync(path.join(SAMPLES, version, `${name}.json`), "utf8"));

// ---------- 画面 ----------

// 规则本来认错了的，改完用 `SAMPLES_BLESS=1 node --test` 重写结果，再逐个看对不对
test("录下来的每一屏都认成原来的结果", () => {
  const versions = fs.readdirSync(SAMPLES);
  assert.ok(versions.length > 1);
  for (const version of versions) {
    for (const name of fs.readdirSync(path.join(SAMPLES, version))) {
      const { about, screen, view: want } = sample(name.replace(/\.json$/, ""), version);
      const found = view(screen);
      if (process.env.SAMPLES_BLESS) fs.writeFileSync(path.join(SAMPLES, version, name), `${JSON.stringify({ about, screen, view: found }, null, 2)}\n`);
      else assert.deepEqual(found, want, `${version}/${name}`);
    }
  }
});

test("1.6.7：按键提示全是小写，列着步骤时转圈的那行离输入框远", () => {
  for (const name of ["ask-command", "ask-command-50", "ask-edit", "ask-create", "ask-file", "question-one", "trust"]) assert.equal(sample(name, "1.6.7").view.screen, "ask", name);
  for (const name of ["steps", "steps-50", "steps-draft", "steps-queued"]) assert.equal(sample(name, "1.6.7").view.busy, "yes", name);
  for (const name of ["jobs", "menu-jobs"]) assert.deepEqual([sample(name, "1.6.7").view.screen, sample(name, "1.6.7").view.busy], ["input", "no"], name);
});

test("旁问画在输入框上面：给问题和答案在哪几行，收着的先展开，没露全的要改高", () => {
  const { screen } = sample("idle");
  const lines = screen.lines.map((line) => ({ ...line }));
  const top = lines.findLastIndex((line) => line.text.startsWith(">")) - 1;
  const with_ = (...rows) => view({ ...screen, lines: [...lines.slice(0, top - 1), ...rows.map((text) => ({ text })), ...lines.slice(top)] });
  const from = top - 1;
  const head = [" ┃ /btw 刚才用的是", " ┃ 哪个函数？", " ┃"];
  const done = with_(...head, " ┃   用的是 bucket()。", " ┃", " ┃   没有别的。", " ┃ Enter/Esc to dismiss");
  assert.deepEqual([done.screen, done.can_send, done.leave, done.ask.state], ["terminal", false, "esc", "none"]);
  assert.deepEqual(done.aside, { ask: "刚才用的是 哪个函数？", rows: [from + 3, from + 5], left: 5 });
  assert.deepEqual(with_(...head, " ┃ Working... (Enter/Esc to cancel)").aside, { ask: "刚才用的是 哪个函数？", busy: true, left: 5 });
  assert.equal(with_(...head, " ┃   一", " ┃ ... (truncated) — Tab to expand · Enter/Esc to dismiss").aside.expand, "tab");
  assert.equal(with_(...head, " ┃   一", " ┃ ↑/↓ to scroll (1-17 of 28) — Tab to collapse · Enter/Esc to dismiss").aside.folded, true);
  // 别的带竖线的不是
  assert.equal(with_(" ┃ 引用一句").aside, undefined);
});

test("批准框比屏幕高：只差标题的照认，再矮的要临时改高，看不成的只能到终端答", () => {
  const { screen, view: whole } = sample("ask-command-long");
  const title = screen.lines.findIndex((line) => line.text === "Command");
  const cut = (count) => ({ ...screen, lines: screen.lines.slice(title + count) });
  // 上面再垫几行，凑够高
  const high = { ...cut(2), lines: [...cut(2).lines.slice(0, 1), ...cut(2).lines.slice(1), ...Array(4).fill({ text: "" })] };
  assert.deepEqual([view(high).ask.title, view(high).ask.body, view(high).ask.choices], ["Command", whole.ask.body, whole.ask.choices]);
  // 命令也看不到了；只剩选项
  for (const small of [cut(4), cut(8)]) {
    const { screen: kind, ask, folded, stretch } = view(small);
    assert.deepEqual([kind, ask.kind, ask.title, ask.choices.map((one) => one.kind), folded, stretch], ["terminal", "dialog", "Command", ["cancel"], true, true]);
  }
});

test("批准框的选项里照抄着命令：里面有和选项长得一样的行，分不清就不给选项", () => {
  const { screen, view: whole } = sample("ask-command-hidden");
  const at = screen.lines.findIndex((line) => line.text === "echo row2");
  assert.ok(at > 0 && whole.ask.choices.length === 4);
  for (const text of ["  1. No, cancel", "> 1. No, cancel", "  3. No, cancel", "  4. No, cancel", "  5. Yes"]) {
    const lines = screen.lines.map((line, row) => (row === at ? { ...line, text } : line));
    assert.equal(view({ ...screen, lines }).ask.kind, "dialog", text);
  }
  // 空行、别的编号写法不影响
  for (const text of ["", "1. No, cancel", "    1. No, cancel"]) {
    const lines = screen.lines.map((line, row) => (row === at ? { ...line, text } : line));
    assert.deepEqual(view({ ...screen, lines }).ask.choices.map((one) => [one.kind, one.key]), [["allow", "1"], ["session", "2"], ["always", "3"], ["deny", "4"]], text);
  }
});

test("批准框：没见过的第二个「Yes」不当成批准这一次，照原话显示", () => {
  const { screen } = sample("ask-create");
  const line = screen.lines.find((one) => one.text.includes("2. No, "));
  line.text = "  2. Yes, open the gates";
  const kinds = view(screen).ask.choices.map((choice) => [choice.kind, choice.label]);
  assert.deepEqual(kinds, [["allow", "Yes, allow creation"], ["other", "Yes, open the gates"]]);
});

test("要人过目的计划：读得到全文的出成批准计划，读不到的只能关掉", () => {
  const { screen } = sample("panel-artifact");
  const seen = view(screen, (name) => ({ file: `/brain/${name}`, body: ["# 计划", "建一个文件"] }));
  assert.deepEqual([seen.screen, seen.ask.kind, seen.ask.title, seen.ask.body], ["ask", "plan", "implementation_plan.md", ["# 计划", "建一个文件"]]);
  assert.deepEqual(seen.ask.choices.map((choice) => [choice.kind, choice.key]), [["allow", "y"], ["deny", "n"], ["cancel", "esc"]]);
  assert.equal(view(screen).ask.kind, "dialog");
});

test("认不出的画面说认不出", () => {
  const lines = (texts) => ({ rev: 1, cols: 80, rows: 24, alt: false, title: "", cursor: null, modes: {}, lines: texts.map((text) => ({ text })) });
  assert.equal(view(lines([])).screen, "starting");
  assert.equal(view(lines(["C:\\work>dir", " a.txt"])).screen, "unknown");
  // 输入框下面多出来几行没见过的
  const { screen } = sample("idle");
  const at = screen.lines.findLastIndex((line) => /^─+$/.test(line.text));
  screen.lines.splice(at + 1, 0, { text: "  一" }, { text: "  二" }, { text: "  三" });
  assert.deepEqual([view(screen).screen, view(screen).can_send], ["unknown", false]);
});

test("一轮是怎么停的：打断的、出错的只写在画面上", () => {
  assert.deepEqual(stopped(sample("interrupted").screen), { text: "" });
  assert.deepEqual(stopped(sample("interrupted-agents").screen), { text: "" });
  assert.match(stopped(sample("error-network").screen).text, /^agent executor error: .*cloudcode-pa\.googleapis\.com.*: Bad Gateway$/);
  assert.equal(stopped(sample("idle").screen), null);
});

// ---------- 记录 ----------

const T0 = Date.UTC(2026, 0, 1);
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString().replace(".000Z", "Z");
const ms = (seconds) => T0 + seconds * 1000;
const user = (step, text, seconds, more = {}) => ({
  step_index: step,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: at(seconds),
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${at(seconds)}.\n</ADDITIONAL_METADATA>`,
  ...more,
});
const reply = (step, seconds, more) => ({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(seconds), model: "gemini-4-neon-low", input_tokens: 100, cache_read_tokens: 900, output_tokens: 10, response_id: "r", ...more });
const result = (step, from, to, text, more = {}) => ({ step_index: step, source: "MODEL", type: "GENERIC", status: "DONE", created_at: at(from), content: `Created At: ${at(from)}\nCompleted At: ${at(to)}\n${text}`, ...more });
const system = (step, seconds, sender, text) => ({ step_index: step, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: at(seconds), content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${at(seconds)} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>` });
const command = (line) => ({ tool_calls: [{ name: "run_command", args: { CommandLine: line, Cwd: "/work/demo", toolSummary: "Say hi" } }] });

const text = (entries) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
function write(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text(entries));
  return file;
}

const books = new Books(reader);
const read = (file, ask = {}) => books.read(file, { mode: "open", ...ask });
const load = (entries) => read(write(path.join(scratch(), "transcript_full.jsonl"), entries));
const kinds = (answer) => answer.items.map((item) => [item.kind, item.status]);

test("记录：一轮里的思考、命令、回答；往后追只给变了的", async () => {
  const file = write(path.join(scratch(), "transcript_full.jsonl"), [user(0, "跑一下", 1), reply(1, 2, { thinking: "想一想", ...command("echo hi") })]);
  const one = await read(file);
  assert.deepEqual(kinds(one), [["user", "done"], ["reasoning", "done"], ["command", "running"]]);
  assert.deepEqual([one.items[0].text, one.items[2].command, one.items[2].cwd, one.items[2].detail], ["跑一下", "echo hi", "/work/demo", "Say hi"]);
  assert.deepEqual([one.open_turn, one.info.model, one.info.effort, one.info.context], [true, "gemini-4-neon", "low", { used: 1000, max: 0 }]);

  // 写到一半的一行先不要
  const [next, last] = [result(2, 3, 5, "Command exited with code 3.\n\nCommand output:\n\r\nhi\r\n"), reply(3, 6, { content: "好了" })];
  const half = JSON.stringify(last).slice(0, 60);
  fs.appendFileSync(file, text([next]) + half);
  const two = await read(file, { mode: "tail", gen: one.gen, tail: one.tail });
  assert.deepEqual(two.items.map((item) => [item.id, item.rev, item.status, item.exit, item.output, item.end - item.at]), [["1.0", 2, "failed", 3, "hi", 2000]]);
  assert.equal(two.open_turn, true);

  fs.appendFileSync(file, text([last]).slice(half.length));
  const three = await read(file, { mode: "tail", gen: two.gen, tail: two.tail });
  assert.deepEqual(kinds(three), [["assistant", "done"], ["turn", "done"]]);
  assert.deepEqual([three.items[1].stop, three.items[1].ms, three.open_turn], ["done", 5000, false]);
});

test("记录：文件变短了从头读；几兆大的读得完", async () => {
  const entries = [];
  for (let turn = 0; turn < 400; turn++) entries.push(user(turn * 2, `第 ${turn} 句`, turn), reply(turn * 2 + 1, turn, { content: "字".repeat(4000) }));
  const file = write(path.join(scratch(), "transcript_full.jsonl"), entries);
  assert.ok(fs.statSync(file).size > 4 << 20);
  const one = await read(file, { limit: 6 });
  assert.deepEqual([one.items.at(-1).turn, one.items.length], [400, 6]);
  write(file, [user(0, "重来", 1), reply(1, 2, { content: "好" })]);
  const two = await read(file, { mode: "tail", gen: one.gen, tail: one.tail });
  // 换了一代：kuaid 看到了会重新打开
  assert.notEqual(two.gen, one.gen);
  assert.deepEqual((await read(file)).items.map((item) => item.text), ["重来", "好", undefined]);
});

test("记录：改文件带着改动和行号，读文件、搜索、步骤、提问各是各的", async () => {
  const calls = [
    { name: "replace_file_content", args: { TargetFile: "/work/a.txt", TargetContent: "一\n二\n三", ReplacementContent: "一\n贰\n三" } },
    { name: "write_to_file", args: { TargetFile: "/work/b.txt", CodeContent: "b\n" } },
    { name: "view_file", args: { AbsolutePath: "/work/a.txt", StartLine: 1, EndLine: 9 } },
    { name: "grep_search", args: { SearchPath: "/work", Query: "贰" } },
    { name: "update_steps", args: { steps: [{ title: "先", status: "done" }, { title: "后", status: "in_progress" }] } },
    { name: "ask_question", args: { questions: [{ question: "选哪个？" }] } },
  ];
  const { items } = await load([
    user(0, "改", 1),
    reply(1, 2, { tool_calls: calls }),
    result(2, 3, 3, "Made 1 replacement in /work/a.txt starting at line 7 (+1/-1 lines)."),
    result(3, 3, 3, "Created /work/b.txt"),
    result(4, 3, 3, "1: 一"),
    result(5, 3, 3, "a.txt:8:贰"),
    result(6, 3, 3, "Steps updated"),
    result(7, 3, 3, "A1: 甲"),
  ]);
  const [, edit, add, look, search, todo, ask] = items;
  assert.deepEqual(edit.files, [{ path: "/work/a.txt", op: "update", hunks: [{ old_start: 7, new_start: 7, lines: [" 一", "-二", "+贰", " 三"] }], added: 1, removed: 1 }]);
  assert.deepEqual([add.files[0].op, add.files[0].hunks[0].lines, add.files[0].added], ["add", ["+b"], 1]);
  assert.deepEqual([look.class, look.target, look.detail, look.output], ["read", "/work/a.txt", "1-9", "1: 一"]);
  assert.deepEqual([search.class, search.target], ["search", "贰"]);
  assert.deepEqual(todo.todos, [{ text: "先", state: "done" }, { text: "后", state: "active" }]);
  assert.deepEqual([ask.target, ask.output], ["选哪个？", "A1: 甲"]);
});

test("记录：截短的那份里参数再编码过一次", async () => {
  const { response_id, ...entry } = reply(1, 2, { tool_calls: [{ name: "run_command", args: { CommandLine: '"echo \\"a\\""', Cwd: '"/work' } }] });
  const { items } = await load([user(0, "跑", 1), entry]);
  assert.deepEqual([items[1].command, items[1].cwd], ['echo "a"', '"/work']);
});

test("记录：拒绝了、打断了一次调用，这一轮就停下", async () => {
  const declined = await load([user(0, "删掉", 1), reply(1, 2, command("rm x")), result(2, 3, 4, "Encountered error in step execution: user denied permission", { status: "ERROR", error: "user denied permission for command" })]);
  assert.deepEqual(kinds(declined), [["user", "done"], ["command", "declined"], ["turn", "done"]]);
  assert.deepEqual([declined.items[2].stop, declined.items[1].output, declined.open_turn], ["interrupted", "", false]);
  const cut = await load([user(0, "跑", 1), reply(1, 2, command("sleep 9")), result(2, 3, 4, "canceled", { status: "CANCELED" })]);
  assert.deepEqual([kinds(cut)[1], cut.items[2].stop], [["command", "stopped"], "interrupted"]);
});

test("记录：没写完就说了下一句，空着步号的是出错了，没空的是打断了", async () => {
  const cut = await load([user(0, "写诗", 1), user(1, "不写了", 5)]);
  assert.deepEqual(kinds(cut), [["user", "done"], ["turn", "done"], ["user", "done"]]);
  assert.deepEqual([cut.items[1].stop, cut.open_turn], ["interrupted", true]);
  const broke = await load([user(0, "写诗", 1), user(2, "再来", 5)]);
  assert.deepEqual(broke.items.map((item) => [item.id, item.kind, item.stop]), [["0", "user", undefined], ["e1", "error", undefined], ["t1", "turn", "error"], ["2", "user", undefined]]);
});

test("记录：转到后台的命令，结果写回原来那一条", async () => {
  const { items } = await load([
    user(0, "跑", 1),
    reply(1, 2, command("npm test")),
    result(2, 3, 13, "Tool is running as a background task with task id: c1/task-2\nTask logs are available at: x\nLog output:\nhalf\n", { status: "RUNNING" }),
    reply(3, 14, { content: "在跑" }),
    system(4, 20, "c1/task-2", 'Task id "c1/task-2" finished with result:\nDuration: 14s\nCommand exited with code 0.\n\nCommand output:\nall\n'),
    reply(5, 21, { content: "过了" }),
  ]);
  assert.deepEqual(items.map((item) => [item.kind, item.turn]), [["user", 1], ["command", 1], ["assistant", 1], ["turn", 1], ["notice", 2], ["assistant", 2], ["turn", 2]]);
  assert.deepEqual([items[1].background, items[1].output, items[1].exit, items[1].end], [true, "all", 0, ms(20)]);
  assert.equal(items[4].text, "后台命令已结束：npm test");
});

test("记录：子代理的回话写进派出去的那一条，带上它做的几步", async () => {
  const log = write(path.join(scratch(), "transcript.jsonl"), [reply(0, 3, command("echo sub")), reply(2, 4, { tool_calls: [{ name: "send_message", args: { Message: "好" } }] })]);
  const born = `Created the following subagent:\n${JSON.stringify({ conversationId: "sub-1", logAbsoluteUri: pathToFileURL(log).href }, null, 2)}\nThe subagent will send you a message.`;
  const entries = [user(0, "派一个", 1), reply(1, 2, { tool_calls: [{ name: "invoke_subagent", args: { Role: "Runner", TypeName: "self", Prompt: "跑" } }] }), result(2, 2, 3, born)];
  const before = await load(entries);
  assert.deepEqual([before.items[1].status, before.items[1].class, before.items[1].target], ["running", "agent", "Runner"]);
  const { items } = await load([...entries, system(3, 5, "sub-1", "跑好了"), reply(4, 6, { content: "好" })]);
  assert.deepEqual([items[1].status, items[1].output, items[1].sub.total, items[1].sub.steps[0].command], ["done", "跑好了", 1, "echo sub"]);
  assert.deepEqual(items.map((item) => item.kind), ["user", "tool", "assistant", "turn"]);
});

test("记录：人停掉的子代理算停了，说下一句时写的那条不显示", async () => {
  const born = 'Created the following subagent:\n{"conversationId": "sub-1", "logAbsoluteUri": ""}';
  const told = 'Subagent "sub-1" has been explicitly canceled by the user and will be idle until you send a message to it directly.';
  const { items } = await load([user(0, "派", 1), reply(1, 2, { tool_calls: [{ name: "invoke_subagent", args: { Role: "Runner" } }] }), result(2, 2, 3, born), reply(3, 4, { content: "派了" }), user(4, "再来", 9), system(5, 9, "system", told)]);
  assert.equal(items[1].status, "stopped");
  assert.ok(items.every((item) => item.kind !== "notice"));
});

test("记录：回退过的只留后写的，接着读到回退的从头读", async () => {
  const file = write(path.join(scratch(), "transcript_full.jsonl"), [user(0, "一", 1), reply(1, 2, { content: "1" }), user(2, "二", 3), reply(3, 4, { content: "2" })]);
  const one = await read(file);
  assert.equal(one.items.filter((item) => item.kind === "user").length, 2);
  fs.appendFileSync(file, text([user(2, "贰", 5), reply(3, 6, { content: "两" })]));
  const two = await read(file, { mode: "tail", gen: one.gen, tail: one.tail });
  const said = ({ items }) => items.filter((item) => item.text).map((item) => item.text);
  assert.deepEqual(said(two), ["贰", "两"]);
  assert.deepEqual(said(await read(file)), ["一", "1", "贰", "两"]);
});

test("记录：压缩、换模型、规划模式加的字、附的图", async () => {
  const media = [{ mime_type: "image/png", uri: "file:///work/a.png" }, { mime_type: "application/pdf", uri: "file:///work/a.pdf" }];
  const planned = user(3, "/plan 建一个", 4);
  planned.content += "\n<SLASH_COMMANDS>\n/plan is a [Slash Command]\n</SLASH_COMMANDS>";
  const moved = user(5, "再来", 6, { media });
  moved.content += "\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini Neon (Low) to Gemini Helium (High). No need to comment on this change.\n</USER_SETTINGS_CHANGE>";
  const { items } = await load([user(0, "/compact", 1), { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: at(3) }, planned, reply(4, 5, { content: "好" }), moved]);
  assert.deepEqual(
    items.map((item) => [item.kind, item.text ?? item.stop]),
    [["user", "/compact"], ["notice", "对话已压缩"], ["turn", "done"], ["user", "建一个"], ["assistant", "好"], ["turn", "done"], ["notice", "模型已切换为 Gemini Helium (High)"], ["user", "再来"]],
  );
  assert.deepEqual(items.at(-1).images, [{ id: "5#0", mime: "image/png" }]);
});

test("记录：出错的一行按原话归类", async () => {
  const rows = [user(0, "跑", 1), { step_index: 1, type: "ERROR_MESSAGE", status: "ERROR", created_at: at(2), error: "Quota limit reached" }];
  const { items, open_turn } = await load(rows);
  assert.deepEqual([items[1].text, items[1].fail, items[2].stop, open_turn], ["Quota limit reached", "limit", "limit", false]);
  // 自己重试成了：还是这一轮，那一条收走；说了下一句的，就是停在这里了
  const again = await load([...rows, reply(2, 5, { content: "好了" })]);
  assert.deepEqual(again.items.map((item) => [item.kind, item.text ?? item.stop, item.turn]), [["user", "跑", 1], ["notice", "", 1], ["assistant", "好了", 1], ["turn", "done", 1]]);
  const next = await load([...rows, user(2, "再来", 9)]);
  assert.deepEqual(next.items.map((item) => item.stop ?? item.kind), ["user", "error", "limit", "user"]);
});

test("记录：停掉的后台命令写回原来那一条，工具写着停的是哪一条", async () => {
  const back = result(2, 3, 13, "Tool is running as a background task with task id: c1/task-2\n", { status: "RUNNING" });
  const rows = [user(0, "跑", 1), reply(1, 2, command("npm run dev")), back, reply(3, 14, { content: "在跑" })];
  const after = async (...more) => (await load([...rows, ...more])).items;
  const told = await after(system(4, 20, "c1/task-2", 'Task id "c1/task-2" was canceled with result:\nDuration: 14s\n'));
  assert.deepEqual([told[1].status, told.some((item) => item.kind === "notice")], ["stopped", false]);
  const kill = { tool_calls: [{ name: "manage_task", args: { Action: "kill", TaskId: "task-2" } }] };
  const killed = await after(reply(4, 15, kill), result(5, 15, 16, "Task killed"));
  const tool = killed.find((item) => item.kind === "tool");
  assert.deepEqual([killed[1].status, tool.name, tool.target], ["stopped", "manage_task.kill", "Say hi"]);
  const idle = await after(system(4, 20, "system", "[Notice] The conversation has been idle for 30m with background tasks or subagents still running."));
  assert.equal(idle[1].status, "done");
  const gone = await after(system(4, 20, "system", "[Notice] All your background tasks have been stopped due to a restart."));
  assert.equal(gone[1].status, "stopped");
});

// ---------- 会话 ----------

const cwd = path.resolve("/work/demo");

/** 一套配置，里面存着 `kept`：会话号 → 它的记录。 */
function home(kept) {
  const config = scratch();
  const dir = path.join(config, "antigravity-cli");
  const history = [];
  for (const [id, entries] of Object.entries(kept)) {
    const file = write(path.join(dir, "brain", id, ".system_generated", "logs", "transcript_full.jsonl"), entries);
    const when = new Date(entries.at(-1).created_at);
    fs.utimesSync(file, when, when);
    history.push({ display: "", timestamp: 0, workspace: cwd, conversationId: id });
  }
  write(path.join(dir, "history.jsonl"), history);
  return { config, argv: ["agy", "--gemini_dir", config], file: (id) => path.join(dir, "brain", id, ".system_generated", "logs", "transcript_full.jsonl") };
}

/** 起一次运行，回它的 `at`。测完关掉：读过记录的一直盯着文件。 */
const opened = [];
test.after(() => opened.forEach((where) => notifications["session.close"]({ at: where })));
function open(argv, conversation) {
  const where = { session: `t${opened.length + 1}`, run: 1, bind: 1, serve: 1 };
  opened.push(where);
  requests["session.open"]({ at: where, group: "session", ctx: { cwd, argv }, argv });
  if (conversation) requests.locate({ at: where, conversation });
  return where;
}

test("认会话：照 kuaid 认出来的；还没认出来的照命令里写的；完全访问的说一声", () => {
  const { argv, file } = home({ c1: [user(0, "一", 1)] });
  const where = open(argv);
  assert.equal(requests.locate({ at: where }).state, "pending");
  const found = requests.locate({ at: where, conversation: "c1" });
  assert.deepEqual([found.state, found.conversation, found.records, found.sure, found.loose], ["bound", "c1", { file: file("c1") }, true, undefined]);
  // 还没说第一句话的没有文件
  assert.deepEqual(requests.locate({ at: where, conversation: "c2" }).records, {});
  const named = requests.locate({ at: open([...argv, "--dangerously-skip-permissions", "--conversation", "c1"]) });
  assert.deepEqual([named.conversation, named.sure, named.loose], ["c1", false, true]);
  const early = requests.locate({ at: open([...argv, "--dangerously-skip-permissions"]) });
  assert.deepEqual([early.state, early.loose], ["pending", true]);
  assert.equal(requests.locate({ at: open(argv), conversation: "../x" }).state, "pending");
});

test("画面上看到打断：这一轮、还在跑的子代理都停下，记录里再写的比它新", async () => {
  const born = 'Created the following subagent:\n{"conversationId": "sub-1", "logAbsoluteUri": ""}';
  const { argv, file } = home({ c1: [user(0, "派", 1), reply(1, 2, { tool_calls: [{ name: "invoke_subagent", args: { Role: "Runner" } }] }), result(2, 2, 3, born)] });
  const where = open(argv);
  // 画面先看到，会话后认出来
  requests.view({ at: where, screen: sample("interrupted-agents").screen });
  requests.locate({ at: where, conversation: "c1" });
  const one = await requests["records.read"]({ at: where, mode: "open" });
  assert.equal(one.open_turn, false);
  assert.deepEqual(one.items.slice(-2).map((item) => [item.id, item.status, item.stop]), [["1.0", "stopped", undefined], ["t1", "done", "interrupted"]]);
  const rev = Math.max(...one.items.filter((item) => item.id === "1.0").map((item) => item.rev));
  fs.appendFileSync(file("c1"), text([user(3, "再来", 9)]));
  const two = await requests["records.read"]({ at: where, mode: "tail", gen: one.gen, tail: one.tail });
  assert.ok(two.items.find((item) => item.id === "1.0").rev > rev);
  assert.equal(two.open_turn, true);
});

test("打断以后往前翻：旧的那页不补停下", async () => {
  const { argv } = home({ c1: [user(0, "一", 1), reply(1, 2, { content: "好" }), user(2, "二", 3)] });
  const where = open(argv, "c1");
  const seen = await requests["records.read"]({ at: where, mode: "open", limit: 1 });
  requests.view({ at: where, screen: sample("interrupted").screen });
  const older = await requests["records.read"]({ at: where, mode: "before", gen: seen.gen, head: seen.head });
  assert.deepEqual(older.items.map((item) => item.kind), ["user", "assistant", "turn"]);
  assert.equal(older.items[2].stop, "done");
});

test("画面上看到出错：原话写进这一轮，说了下一句也留着", async () => {
  const { argv, file } = home({ c1: [user(0, "写", 1)] });
  const where = open(argv, "c1");
  const { screen } = sample("error-network");
  requests.view({ at: where, screen });
  const one = await requests["records.read"]({ at: where, mode: "open" });
  assert.deepEqual(one.items.map((item) => [item.id, item.kind]), [["0", "user"], ["e1", "error"], ["t1", "turn"]]);
  assert.match(one.items[1].text, /Bad Gateway/);
  assert.deepEqual([one.items[1].fail, one.items[2].stop], ["server", "error"]);
  requests.view({ at: where, screen: sample("idle").screen });
  fs.appendFileSync(file("c1"), text([user(2, "再来", 9)]));
  const two = await requests["records.read"]({ at: where, mode: "tail", gen: one.gen, tail: one.tail });
  assert.match(two.items.find((item) => item.id === "e1").text, /Bad Gateway/);
});

test("记录最后是出错：画面上还在重试的不算完，停在输入框上才算", async () => {
  const { argv } = home({ c1: [user(0, "写", 1), { step_index: 1, type: "ERROR_MESSAGE", status: "ERROR", created_at: at(2), error: "Quota limit reached" }] });
  const where = open(argv, "c1");
  requests.view({ at: where, screen: sample("busy-command").screen });
  const one = await requests["records.read"]({ at: where, mode: "open" });
  assert.deepEqual(one.items.map((item) => item.stop ?? item.kind), ["user", "error"]);
  assert.equal(one.open_turn, true);
  requests.view({ at: where, screen: sample("idle").screen });
  const two = await requests["records.read"]({ at: where, mode: "tail", gen: one.gen, tail: one.tail });
  assert.deepEqual([two.items.map((item) => item.stop), two.open_turn], [["limit"], false]);
});

test("启动时给了完全访问的：状态行写着自动也是完全访问，规划照旧", () => {
  const where = open(["agy", "--dangerously-skip-permissions"]);
  const mode = (name) => requests.view({ at: where, screen: sample(name).screen }).status.mode;
  assert.deepEqual([mode("idle"), mode("plan-done")], ["full", "plan"]);
});

test("列出对话：最近的在前，没说过话的、子代理的不列，凑够一页接着往后", () => {
  const { argv } = home({ a: [user(0, "甲", 10)], b: [system(0, 20, "x", "子代理的活")], c: [user(0, "丙", 30)] });
  const list = (after, where = cwd) => requests["sessions.list"]({ ctx: { cwd: where, argv, program: "agy" }, limit: 1, after });
  const one = list();
  assert.deepEqual(one.sessions.map((session) => [session.title, session.ref.conversation, session.updated]), [["丙", "c", ms(30)]]);
  const two = list(one.next);
  assert.deepEqual([two.sessions.map((session) => session.title), two.next], [["甲"], undefined]);
  assert.deepEqual(list(undefined, path.resolve("/work/other")), { sessions: [] });
});

test("标题、目录照程序的列表", (t) => {
  let sqlite;
  try {
    sqlite = require("node:sqlite");
  } catch {
    return t.skip("这个 Node.js 没有 node:sqlite");
  }
  const { argv, config } = home({ a: [user(0, "甲", 10)], b: [user(0, "乙", 20)] });
  const db = new sqlite.DatabaseSync(path.join(config, "antigravity-cli", "conversation_summaries.db"));
  db.exec("create table conversation_summaries (conversation_id text, title text, workspace_uris text, non_top_level integer)");
  const add = db.prepare("insert into conversation_summaries values (?, ?, ?, ?)");
  add.run("a", "Do A", JSON.stringify([pathToFileURL(cwd).href]), 0);
  add.run("b", "Sub", JSON.stringify([pathToFileURL(cwd).href]), 1);
  db.close();
  const { sessions: found } = requests["sessions.list"]({ ctx: { cwd, argv, program: "agy" }, limit: 10 });
  assert.deepEqual(found.map((session) => session.title), ["Do A"]);
});

test("在存着的全部对话里找字：几套配置存在同一处的只看一遍", async () => {
  const { argv, config, file } = home({ a: [user(0, "失败要重试", 1), reply(1, 2, { content: "加了 Retry" })], b: [user(0, "看看", 1)] });
  const again = path.join(scratch(), "again");
  fs.symlinkSync(config, again, "junction");
  const ctxs = [argv, ["agy", `--gemini_dir=${again}`]].map((one) => ({ argv: one, program: "agy" }));
  const { sessions: found } = await requests["sessions.search"]({ ctxs, query: "重试", limit: 10, ms: 60000 });
  assert.deepEqual(found.map((session) => [session.ref.conversation, session.ref.origin.cwd, session.title]), [["a", cwd, "失败要重试"]]);
  assert.deepEqual(found[0].hits.map((hit) => [hit.item, hit.role]), [["0", "user"]]);
  assert.deepEqual(requests["handoff.path"]({ ref: found[0].ref }), { path: file("a") });
  assert.throws(() => requests["handoff.path"]({ ref: { conversation: "没有" } }), { code: codes.MISSING });
});

test("没在跑的对话照它的那套配置读", async () => {
  const { argv, config } = home({ a: [user(0, "在另一套里", 1)] });
  const { origin } = requests["config.resolve"]({ ctx: { cwd, argv } });
  assert.deepEqual(origin, { config_dir: config, cwd });
  assert.equal((await requests["records.read"]({ ref: { conversation: "a", origin }, mode: "open" })).items[0].text, "在另一套里");
});

test("取一张图", async () => {
  const image = path.join(scratch(), "a.png");
  fs.writeFileSync(image, "png");
  const { argv } = home({ a: [user(0, "看图", 1, { media: [{ mime_type: "image/png", uri: pathToFileURL(image).href }, { mime_type: "image/png", uri: "file:///没有.png" }] })] });
  const where = open(argv, "a");
  assert.deepEqual(await requests["records.image"]({ at: where, id: "0#0" }), { mime: "image/png", data: Buffer.from("png").toString("base64") });
  for (const id of ["0#1", "0#2", "../x"]) await assert.rejects(requests["records.image"]({ at: where, id }), { code: codes.MISSING });
});

test("子代理生成的图摆在派出去的那一条上，从子代理的记录里取", async () => {
  const image = path.join(scratch(), "dot.jpg");
  fs.writeFileSync(image, "jpg");
  const media = [{ mime_type: "image/jpeg", uri: pathToFileURL(image).href }];
  const sub = [
    reply(0, 3, { tool_calls: [{ name: "generate_image", args: { ImageName: "dot", Prompt: "一个圆点" } }] }),
    { ...result(1, 3, 4, "Generated image is saved at dot.jpg."), media },
    reply(2, 4, { tool_calls: [{ name: "view_file", args: { AbsolutePath: "/w/a.png" } }] }),
    { ...result(3, 4, 5, "The following is the end"), media },
  ];
  const { argv, file } = home({ a: [user(0, "画一个", 1)], "sub-1": sub });
  const born = `Created the following subagent:\n${JSON.stringify({ conversationId: "sub-1", logAbsoluteUri: pathToFileURL(file("sub-1")).href }, null, 2)}\n`;
  const calls = { tool_calls: [{ name: "invoke_subagent", args: { Role: "Image Generator" } }] };
  fs.writeFileSync(file("a"), text([user(0, "画一个", 1), reply(1, 2, calls), result(2, 2, 3, born), system(3, 5, "sub-1", "dot.jpg")]));
  const where = open(argv, "a");
  const { items } = await requests["records.read"]({ at: where, mode: "open" });
  // 它看过的图不摆，生成的才摆
  assert.deepEqual(items[1].images, [{ id: "sub-1/1#0", mime: "image/jpeg" }]);
  assert.equal(items[1].sub.steps[0].target, "dot");
  assert.equal((await requests["records.image"]({ at: where, id: "sub-1/1#0" })).data, Buffer.from("jpg").toString("base64"));
  for (const id of ["sub-1/1#1", "../a/1#0", "sub-2/1#0"]) await assert.rejects(requests["records.image"]({ at: where, id }), { code: codes.MISSING });
});

test("在同一个终端里退出再启动：上一次的关闭晚到，不动新的", async () => {
  const { argv } = home({ one: [user(0, "第一次", 1)], two: [user(0, "第二次", 2)] });
  const where = (run) => ({ session: "again", run, bind: 1, serve: 1 });
  const start = (run, id) => {
    requests["session.open"]({ at: where(run), group: "session", argv });
    requests.locate({ at: where(run), conversation: id });
  };
  const said = async (run) => (await requests["records.read"]({ at: where(run), mode: "open" })).items[0].text;
  start(1, "one");
  assert.equal(await said(1), "第一次");
  start(2, "two");
  notifications["session.close"]({ at: where(1), group: "session" });
  assert.equal(await said(2), "第二次");
  await assert.rejects(said(1), { code: codes.STALE });
  notifications["session.close"]({ at: where(2), group: "session" });
  await assert.rejects(said(2), { code: codes.STALE });
});

// ---------- 启动 ----------

test("启动、恢复的参数表", () => {
  const made = plan({ ctx: { argv: [] }, options: { model: "gemini-4-neon", effort: "low", mode: "edits", speed: "fast" } }, false);
  assert.deepEqual(made.argv, ["agy", "--model", "gemini-4-neon", "--effort", "low", "--mode", "accept-edits"]);
  assert.deepEqual(made.with_prompt.argv.slice(-2), ["-i", "{prompt}"]);
  assert.deepEqual([made.conversation, made.refused.map((one) => one.option)], [undefined, ["speed"]]);
  const back = plan({ ctx: { argv: ["agy", "--sandbox"] }, ref: { conversation: "c1" }, options: { mode: "full" } }, true);
  assert.deepEqual([back.argv, back.conversation], [["agy", "--sandbox", "--conversation", "c1", "--dangerously-skip-permissions"], "c1"]);
  assert.throws(() => plan({ ctx: {}, ref: { conversation: "a b" } }, true), { code: codes.BAD_PARAMS });
  assert.deepEqual(plan({ ctx: {}, options: { mode: "x", effort: "y" }, runner: { key: "k" } }, false).refused.map((one) => one.option), ["chat", "effort", "mode"]);
});

test("每次询问：用只管这一次的设置", (t) => {
  const data = scratch();
  const before = process.env.KUAI_PLUGIN_DATA;
  process.env.KUAI_PLUGIN_DATA = data;
  t.after(() => (before === undefined ? delete process.env.KUAI_PLUGIN_DATA : (process.env.KUAI_PLUGIN_DATA = before)));
  const written = ({ argv }) => JSON.parse(fs.readFileSync(argv.at(-1), "utf8"));
  const made = (...own) => plan({ ctx: { argv: ["agy", ...own], cwd: data }, options: { mode: "supervised" } }, false);
  assert.deepEqual(made().argv.slice(0, 2), ["agy", "--settings"]);
  assert.deepEqual(written(made()), { agentMode: "", toolPermission: "request-review" });
  // 命令里自己写了的并进来，文件、直接写着的都行；比「要问」还严的照旧
  const own = { toolPermission: "strict", model: "x" };
  fs.writeFileSync(path.join(data, "own.json"), JSON.stringify(own));
  for (const way of [["--settings", "own.json"], ["--settings={}", "--settings", JSON.stringify(own)]]) assert.deepEqual(written(made(...way)), { ...own, agentMode: "" });
  const odd = made("--settings", "none.json");
  assert.deepEqual([odd.argv, odd.refused.map((one) => one.option)], [["agy", "--settings", "none.json"], ["mode"]]);
});

test("模型：编号、名字里的思考深度拆开，画面上的名字对得上编号", () => {
  const listed = ["gemini-4-neon-high", "gemini-4-neon-low"].map((id) => ({ id, name: `Gemini Neon (${id.endsWith("low") ? "Low" : "High"})` }));
  assert.deepEqual(models.group([...listed, { id: "solo", name: "Solo (Neon)" }]), [
    { id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "high"] },
    { id: "solo", name: "Solo (Neon)", efforts: [] },
  ]);
  assert.deepEqual([models.idOf("Gemini Neon"), models.idOf("Orchestrator", "Gemini Neon"), models.idOf("New One")], ["gemini-4-neon", "gemini-pro-orchestrator-neon", "New One"]);
});

test("起插件：握手、认画面、读记录、列模型", async () => {
  const { argv, config } = home({ c1: [user(0, "一", 1), reply(1, 2, { content: "1" })] });
  fs.writeFileSync(path.join(config, "antigravity-cli", "settings.json"), JSON.stringify({ model: "Gemini Helium (High)", agentMode: "plan", queuedMessages: "send-immediately" }));
  // 替 `kuai api models.list` 答；`agy` 不起
  const root = scratch();
  const kuai = path.join(root, process.platform === "win32" ? "kuai-here.exe" : "kuai-here");
  fs.writeFileSync(kuai, "", { mode: 0o755 });
  const list = [{ id: "gemini-helium-high", name: "Gemini Helium (High)" }, { id: "gemini-helium-low", name: "Gemini Helium (Low)" }];
  fs.writeFileSync(path.join(root, "fake.js"), `console.log(${JSON.stringify(JSON.stringify({ models: list }))});`);
  fs.writeFileSync(
    path.join(root, "swap.js"),
    `const child = require("node:child_process");
const { spawn } = child;
child.spawn = (file, args, options) => spawn(process.execPath, file === ${JSON.stringify(kuai)} ? [${JSON.stringify(path.join(root, "fake.js"))}] : ["-p", "'1.6.4'"], options);`,
  );
  const one = stand(["-r", path.join(root, "swap.js"), path.join(__dirname, "main.js")], { env: { KUAI_BIN: kuai, KUAI_PLUGIN_DATA: root } });
  assert.ok((await one.hello()).result);
  const where = { session: "t1", run: 1, bind: 1, serve: 1 };
  const call = async (method, params) => {
    const { result: got, error } = await one.call(method, params);
    assert.equal(error, undefined);
    return got;
  };
  await call("session.open", { at: where, group: "session", ctx: { cwd, argv }, argv });
  assert.equal((await call("locate", { at: where, conversation: "c1" })).state, "bound");
  assert.deepEqual((await call("records.read", { at: where, mode: "open" })).items.map((item) => item.kind), ["user", "assistant", "turn"]);
  const { screen, view: want } = sample("ask-command");
  assert.deepEqual(await call("view", { at: where, screen }), want);
  const caps = await call("caps", { ctx: { cwd, argv, command: "agy" } });
  assert.deepEqual(caps.models, [{ id: "gemini-helium", name: "Gemini Helium", efforts: ["low", "high"], default: true, effort: "high" }]);
  assert.deepEqual([caps.modes.find((mode) => mode.default).id, caps.steer], ["plan", true]);
  assert.equal(await one.end(), 0);
});

test("问一句：会话留在自己的目录里，问完删掉", async () => {
  const { argv, config } = home({});
  fs.writeFileSync(path.join(config, "antigravity-cli", "settings.json"), JSON.stringify({ model: "Gemini Helium (High)" }));
  const root = scratch();
  // 替 agy：把收到的参数、问题写回来，留一个会话
  fs.writeFileSync(
    path.join(root, "fake.js"),
    `const fs = require("node:fs"), path = require("node:path");
const argv = process.argv.slice(2);
const own = argv[argv.indexOf("--gemini_dir") + 1];
fs.mkdirSync(path.join(own, "antigravity-cli", "brain", "c9"), { recursive: true });
const asked = JSON.parse(fs.readFileSync(0, "utf8")).message.content;
const answer = asked.includes("fail") ? { status: "ERROR", error: "You are not logged in" } : { status: "SUCCESS", response: argv.slice(argv.indexOf("--model"), argv.indexOf("--log-file")).join(" ") + "|" + asked.split("\\n").at(-1) + "\\n" };
console.log(JSON.stringify({ event: "init" }));
console.log(JSON.stringify({ event: "result", result: answer }));`,
  );
  fs.writeFileSync(
    path.join(root, "swap.js"),
    `const child = require("node:child_process");
const { spawn } = child;
child.spawn = (file, args, options) => spawn(process.execPath, args.includes("--gemini_dir") ? [${JSON.stringify(path.join(root, "fake.js"))}, ...args] : ["-p", "'1.6.7'"], options);`,
  );
  // 没装 agy 的机器上也找得到它；不真起
  fs.writeFileSync(path.join(root, process.platform === "win32" ? "agy.exe" : "agy"), "", { mode: 0o755 });
  const env = { KUAI_PLUGIN_DATA: root, PATH: `${root}${path.delimiter}${process.env.PATH}` };
  const one = stand(["-r", path.join(root, "swap.js"), path.join(__dirname, "main.js")], { env });
  assert.ok((await one.hello()).result);
  const good = await one.call("oneshot", { ctx: { cwd: root, argv }, prompt: "在吗" });
  assert.equal(good.result?.text, "--model gemini-helium --effort low|在吗");
  const bad = await one.call("oneshot", { ctx: { cwd: root, argv }, prompt: "fail" });
  assert.match(bad.error.message, /not logged in/);
  assert.deepEqual(fs.readdirSync(path.join(root, "ask", "antigravity-cli")), ["ask.json"]);
  assert.equal(await one.end(), 0);
});
