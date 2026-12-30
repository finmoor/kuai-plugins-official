// node --test plugins/pi-agent/test.js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { Books } = require("./jsonl.js");
const { codes } = require("./kuai.js");
const { modelsOf, notifications, plan, requests } = require("./main.js");
const { image, reader, said, title } = require("./records.js");
const sessions = require("./sessions.js");
const { marker, roomOf, view } = require("./view.js");

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-"));
}

/** 写一份会话文件：`entries` 接在头后面。 */
function write(dir, id, cwd, created, entries) {
  const stamp = new Date(created).toISOString();
  const file = path.join(dir, `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  const head = { type: "session", version: 3, id, timestamp: stamp, cwd };
  fs.writeFileSync(file, [head, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

const at = (seconds) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const user = (id, parentId, text, seconds) => ({ type: "message", id, parentId, timestamp: at(seconds), message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id, parentId, content, stopReason, seconds) => ({ type: "message", id, parentId, timestamp: at(seconds), message: { role: "assistant", content, stopReason, usage: { totalTokens: 1200 } } });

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

test("模型列表：只认表里的行，没有模型时的说明不算", () => {
  const table = "provider  model  context  max-out  thinking  images\nacme      big    200K     32K      yes       no    \nacme      small  8K       4K       no        no    \n";
  const models = modelsOf(table, { defaultProvider: "acme", defaultModel: "small", defaultThinkingLevel: "low" });
  assert.deepEqual(models.map((one) => [one.id, one.effort, one.default]), [["acme/big", "low", false], ["acme/small", "", true]]);
  const help = "No models available. Use /login or set an API key. See:\n  /opt/my tools/pi/docs/providers.md\n  /opt/my tools/pi/docs/models.md\n";
  assert.deepEqual(modelsOf(help, {}), []);
  assert.deepEqual(modelsOf("", {}), []);
});

test("人敲的字里有 cancel 不当成面板", () => {
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, "samples/1.2.0/draft.json"), "utf8"));
  const row = sample.screen.lines.findIndex((line) => line.text === sample.view.draft.text);
  sample.screen.lines[row] = { ...sample.screen.lines[row], text: "press esc to cancel" };
  const seen = view(sample.screen);
  assert.equal(seen.screen, "input");
  assert.equal(seen.draft.text, "press esc to cancel");
});

/** 读一次 `file`：同一个 `books` 接着上次的。 */
const books = new Books(reader);
const read = (file, ask = {}) => books.read(file, { mode: "open", ...ask });
const lines = (entries) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
const answer = (id, parentId, toolCallId, content, seconds) => ({ type: "message", id, parentId, timestamp: at(seconds), message: { role: "toolResult", toolCallId, content, isError: false } });

test("记录：一轮里的思考、调用、结果、回答；往后追只给变了的", async () => {
  const file = write(scratch(), "s1", "/work/demo", Date.UTC(2026, 0, 1), [
    { type: "model_change", id: "m1", parentId: null, timestamp: at(0), provider: "acme", modelId: "big" },
    { type: "thinking_level_change", id: "m2", parentId: "m1", timestamp: at(0), thinkingLevel: "low" },
    user("u1", "m2", "跑一下", 1),
    assistant("a1", "u1", [{ type: "thinking", thinking: "想一想" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "echo hi" } }], "toolUse", 2),
  ]);
  const first = await read(file);
  assert.deepEqual(first.items.map((item) => [item.kind, item.status]), [["user", "done"], ["reasoning", "done"], ["command", "running"]]);
  assert.deepEqual([first.open_turn, first.info.model, first.info.effort], [true, "acme/big", "low"]);

  // 结果和回答写进来：调用那一条改了（修订号加一），多出回答和一轮结束
  fs.appendFileSync(file, lines([answer("r1", "a1", "c1", [{ type: "text", text: "hi\n" }], 3), assistant("a2", "r1", [{ type: "text", text: "好了" }], "stop", 4)]));
  const more = await read(file, { mode: "tail", gen: first.gen, tail: first.tail });
  assert.deepEqual(more.items.map((item) => [item.kind, item.rev]), [["command", 2], ["assistant", 1], ["turn", 1]]);
  assert.deepEqual([more.items[0].output, more.items[0].status, more.items[2].stop, more.items[2].ms], ["hi\n", "done", "done", 3000]);
  assert.equal(more.open_turn, false);
});

test("记录：打断的这一轮里没等到结果的调用算停下了", async () => {
  const call = (id) => ({ type: "toolCall", id, name: "bash", arguments: { command: "sleep 9" } });
  const file = write(scratch(), "s1", "/work/demo", Date.UTC(2026, 0, 1), [user("u1", null, "跑一下", 1), assistant("a1", "u1", [call("c1"), call("c2")], "toolUse", 2), answer("r1", "a1", "c1", [], 3)]);
  assert.deepEqual((await read(file)).items.map((item) => item.status), ["done", "done", "running"]);
  fs.appendFileSync(file, lines([user("u2", "r1", "算了", 4)]));
  const { items } = await read(file);
  assert.deepEqual(items.map((item) => [item.kind, item.status]), [["user", "done"], ["command", "done"], ["command", "stopped"], ["turn", "done"], ["user", "done"]]);
  assert.equal(items[3].stop, "interrupted");
});

test("记录：改了哪几行，末尾的换行不另算一行", async () => {
  const tool = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
  const file = write(scratch(), "s1", "/work/demo", Date.UTC(2026, 0, 1), [
    user("u1", null, "写", 1),
    assistant("a1", "u1", [tool("c1", "write", { path: "a.txt", content: "一\n二\n" }), tool("c2", "edit", { path: "a.txt", edits: [{ oldText: "二\n", newText: "" }] })], "toolUse", 2),
  ]);
  const files = (await books.read(file, { mode: "open" })).items.filter((item) => item.kind === "edit").map((item) => item.files[0]);
  assert.deepEqual(files.map((one) => [one.hunks[0].lines, one.added, one.removed]), [[["+一", "+二"], 2, 0], [["-二"], 0, 1]]);
});

test("记录里的图：人附的、read 读出来的，要看时再取", async () => {
  const picture = (data) => ({ type: "image", data, mimeType: "image/png" });
  const file = write(scratch(), "s1", "/work/demo", Date.UTC(2026, 0, 1), [
    { ...user("u1", null, "", 1), message: { role: "user", content: [{ type: "text", text: "看这两张" }, picture("AAAA"), picture("BBBB")] } },
    assistant("a1", "u1", [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "shot.png" } }], "toolUse", 2),
    answer("r1", "a1", "c1", [{ type: "text", text: "Read image file [image/png]" }, picture("CCCC")], 3),
    assistant("a2", "r1", [{ type: "text", text: "看到了" }], "stop", 4),
  ]);
  const { items } = await read(file);
  const png = (id) => ({ id, mime: "image/png" });
  assert.deepEqual(items.map((item) => item.images), [[png("u1#0"), png("u1#1")], [png("r1#0")], undefined, undefined]);
  assert.deepEqual(await image(file, "u1#1"), { mime: "image/png", data: "BBBB" });
  assert.deepEqual(await image(file, "r1#0"), { mime: "image/png", data: "CCCC" });
  for (const none of ["u1#2", "u1", "zz#0", "a2#0"]) assert.equal(await image(file, none), null, none);
});

test("记录：回到前面另起一支，换一代", async () => {
  const file = write(scratch(), "s1", "/work/demo", Date.UTC(2026, 0, 1), [user("u1", null, "第一句", 1), assistant("a1", "u1", [{ type: "text", text: "甲" }], "stop", 2), user("u2", "a1", "第二句", 3)]);
  const first = await read(file);
  assert.equal(first.items.length, 4);
  // 新的一条接在第一轮的回答下面：现在这一支不带「第二句」
  fs.appendFileSync(file, lines([user("u3", "a1", "换个问法", 4)]));
  const stale = await read(file, { mode: "tail", gen: first.gen, tail: first.tail });
  assert.notEqual(stale.gen, first.gen);
  assert.equal(stale.items.length, 0);
  assert.deepEqual((await read(file)).items.filter((item) => item.kind === "user").map((item) => item.text), ["第一句", "换个问法"]);
});

test("标题：第一句话；附着大图的也读得到", async () => {
  const picture = { type: "image", data: "A".repeat(300_000), mimeType: "image/png" };
  const file = write(scratch(), "s1", "/work/demo", Date.UTC(2026, 0, 1), []);
  assert.equal(await title(file), "");
  fs.appendFileSync(file, lines([{ ...user("u1", null, "", 1), message: { role: "user", content: [picture, { type: "text", text: "看这张\n第二行" }] } }]));
  assert.equal(await title(file), "看这张");
});

test("会话存在哪、这次运行连着哪个", () => {
  const home = scratch();
  const env = { PI_CODING_AGENT_DIR: home };
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const name = process.platform === "win32" ? "--C--work-demo--" : "--work-demo--";
  assert.equal(sessions.sessionDir(cwd, [], env), path.join(home, "sessions", name));
  // 另指了目录的：参数、变量、`cwd` 里的设置、配置目录里的设置，先写的优先
  assert.equal(sessions.movedTo(cwd, [], env), "");
  const here = scratch();
  const setting = (dir, sessionDir) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ sessionDir }));
  };
  setting(home, "~/talks");
  assert.equal(sessions.sessionDir(here, [], env), path.join(os.homedir(), "talks"));
  setting(path.join(here, ".pi"), "talks");
  assert.equal(sessions.sessionDir(here, [], env), path.join(here, "talks"));
  const moved = { ...env, PI_CODING_AGENT_SESSION_DIR: path.join(home, "moved") };
  assert.equal(sessions.sessionDir(here, [], moved), path.join(home, "moved"));
  assert.equal(sessions.sessionDir(here, ["pi", "--session-dir", "~/flat"], moved), path.join(os.homedir(), "flat"));
  fs.unlinkSync(path.join(home, "settings.json"));

  const dir = sessions.sessionDir(cwd, [], env);
  fs.mkdirSync(dir, { recursive: true });
  const started = Date.UTC(2026, 0, 2);
  const run = { cwd, argv: ["pi"], env, started, fresh: 0 };
  // 以前的对话不是这次运行的
  write(dir, "old", cwd, started - 60000, []);
  fs.utimesSync(path.join(dir, fs.readdirSync(dir)[0]), new Date(started - 50000), new Date(started - 50000));
  assert.equal(sessions.locate(run), null);
  // 启动时指定了会话号、还没说话：认得，文件还没有
  const named = { ...run, argv: ["pi", "--session-id", "mine"] };
  assert.deepEqual(sessions.locate(named), { file: "", id: "mine", sure: true });
  const mine = write(dir, "mine", cwd, started + 1000, []);
  assert.deepEqual(sessions.locate(named), { file: mine, id: "mine", sure: true });
  // 没指定的：进程起来以后建的那个
  assert.deepEqual(sessions.locate(run), { file: mine, id: "mine", sure: true });
  // 在程序里新开了对话：说第一句话之前没有文件，之后是新的那个
  const fresh = { ...named, fresh: started + 30000 };
  assert.equal(sessions.locate(fresh), null);
  const next = write(dir, "next", cwd, started + 31000, []);
  assert.deepEqual(sessions.locate(fresh), { file: next, id: "next", sure: true });
});

test("同一个目录里开着几个：各认各的对话", async () => {
  const home = scratch();
  const [cwd, env] = ["/work/demo", { PI_CODING_AGENT_DIR: home }];
  const dir = sessions.sessionDir(cwd, [], env);
  fs.mkdirSync(dir, { recursive: true });
  const t = Date.UTC(2026, 0, 2);
  const at = (session, run = 1) => ({ session, run, bind: 1, serve: 1 });
  const open = (session, started, conversation, argv = ["pi"], run = 1) =>
    requests["session.open"]({ at: at(session, run), group: "session", argv, ctx: { cwd, env }, started, conversation });
  const now = (session, run = 1) => requests.locate({ at: at(session, run) }).conversation ?? null;
  // 甲、乙从 Kuai 开，指定了会话号；丙、丁是在终端里敲的
  open("甲", t, "aaa");
  open("乙", t + 20_000, "bbb");
  open("丙", t + 40_000);
  open("丁", t + 60_000);
  const old = write(dir, "fff-old", cwd, t - 900_000, []);
  fs.utimesSync(old, new Date(t - 800_000), new Date(t - 800_000));
  const say = (id, created, spoken) => {
    const file = write(dir, id, cwd, created, []);
    fs.utimesSync(file, new Date(spoken), new Date(spoken));
  };
  // 说话的先后和开的先后不一样
  say("ddd", t + 61_000, t + 70_000);
  assert.deepEqual(["甲", "乙", "丙", "丁"].map((one) => now(one)), ["aaa", "bbb", null, "ddd"]);
  say("aaa", t + 1000, t + 71_000);
  say("ccc", t + 41_000, t + 72_000);
  say("bbb", t + 21_000, t + 73_000);
  assert.deepEqual(["甲", "乙", "丙", "丁"].map((one) => now(one)), ["aaa", "bbb", "ccc", "ddd"]);
  // 乙在里面新开了对话，说第一句话以前、以后都不归甲
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, "samples/1.2.0/idle-new-session.json"), "utf8"));
  const blank = { ...sample.screen, lines: sample.screen.lines.filter((line) => !/New session/i.test(line.text)) };
  assert.equal(marker(blank), null);
  for (const screen of [blank, sample.screen]) requests.view({ at: at("乙"), screen });
  assert.equal(now("乙"), null);
  say("eee", Date.now(), Date.now());
  assert.deepEqual(["甲", "丁", "乙", "甲"].map((one) => now(one)), ["aaa", "ddd", "eee", "aaa"]);
  // 丁休眠了，它的对话也不归别人；恢复后还是它的
  await notifications["session.close"]({ at: at("丁") });
  say("ddd", t + 61_000, t + 80_000);
  assert.deepEqual(["甲", "乙", "丙"].map((one) => now(one)), ["aaa", "eee", "ccc"]);
  const file = (id) => sessions.byId(dir, id).file;
  open("丁", t + 90_000, undefined, ["pi", "--session", file("ddd")], 2);
  assert.deepEqual([now("甲"), now("丁", 2)], ["aaa", "ddd"]);
  // 别的终端用过的，指定了恢复它就是它：写会话号、号的开头、文件都行
  for (const [nth, argv] of [["--session-id", "ccc"], ["--session", "cc"], ["--session", file("ccc")]].entries()) {
    open(`戊${nth}`, t + 100_000 + nth * 20_000, undefined, ["pi", ...argv]);
    assert.equal(now(`戊${nth}`), "ccc");
  }
  // 指定了、还没轮到认的，也不归别人
  open("己", t + 200_000);
  open("庚", t + 201_000, undefined, ["pi", "--session", old]);
  fs.utimesSync(old, new Date(t + 210_000), new Date(t + 210_000));
  assert.equal(now("己"), null);
  assert.equal(now("庚"), "fff-old");
});

test("在同一个终端里退出再启动：上一次的关闭晚到，不动新的", async () => {
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const env = { PI_CODING_AGENT_DIR: scratch() };
  const dir = sessions.sessionDir(cwd, [], env);
  fs.mkdirSync(dir, { recursive: true });
  write(dir, "one", cwd, Date.UTC(2026, 0, 1), [user("u1", null, "第一次", 1)]);
  write(dir, "two", cwd, Date.UTC(2026, 0, 2), [user("u1", null, "第二次", 1)]);
  const at = (run) => ({ session: "t1", run, bind: 1, serve: 1 });
  const open = (run, id) => requests["session.open"]({ at: at(run), group: "session", ctx: { cwd, env }, argv: ["pi", "--session-id", id] });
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
  const made = plan({ ctx: { argv: [] }, options: { model: "acme/big", effort: "low", mode: "plan" } }, false);
  assert.deepEqual(made.argv.slice(0, 2), ["pi", "--session-id"]);
  assert.equal(made.conversation, made.argv[2]);
  assert.deepEqual(made.argv.slice(3), ["--model", "acme/big", "--thinking", "low"]);
  assert.deepEqual(made.with_prompt.argv.slice(-2), ["--", "{prompt}"]);
  assert.deepEqual(made.refused.map((one) => one.option), ["mode"]);

  const dir = scratch();
  const file = write(dir, "s9", "/work/demo", Date.UTC(2026, 0, 1), []);
  const back = plan({ ctx: { argv: ["pi", "--no-mcp"] }, ref: { conversation: "s9", records: { file } } }, true);
  assert.deepEqual(back.argv, ["pi", "--no-mcp", "--session", file]);
  assert.equal(back.conversation, "s9");
});

test("预设用了另一套配置：没在跑的对话照那一套找", async () => {
  const home = scratch();
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const env = { PI_CODING_AGENT_DIR: home };
  const dir = sessions.sessionDir(cwd, [], env);
  fs.mkdirSync(dir, { recursive: true });
  const file = write(dir, "s9", cwd, Date.UTC(2026, 0, 1), [user("u1", null, "在另一套里", 1)]);
  const { origin } = requests["config.resolve"]({ ctx: { cwd, env } });
  assert.deepEqual(origin, { config_dir: home, cwd });
  const ref = { conversation: "s9", origin };
  assert.equal(requests["handoff.path"]({ ref }).path, file);
  assert.equal((await requests["records.read"]({ ref, mode: "open" })).items[0].text, "在另一套里");
  assert.deepEqual(plan({ ctx: { argv: [], cwd }, ref }, true).argv, ["pi", "--session", file]);

  // 会话另放在别处的预设：在哪也记进引用
  const flat = scratch();
  const other = write(flat, "s8", cwd, Date.UTC(2026, 0, 1), [user("u1", null, "另放的", 1)]);
  const made = requests["config.resolve"]({ ctx: { cwd, env, argv: ["pi", "--session-dir", flat] } });
  assert.deepEqual(made.records, { dir: flat });
  assert.equal(requests["handoff.path"]({ ref: { conversation: "s8", ...made } }).path, other);
  assert.throws(() => requests["handoff.path"]({ ref: { conversation: "s9", ...made } }), { code: codes.MISSING });
  const { sessions: listed } = await requests["sessions.list"]({ ctx: { cwd, env, argv: ["pi", "--session-dir", flat], program: "pi-agent/pi" } });
  assert.deepEqual(listed.map((one) => [one.ref.conversation, one.title]), [["s8", "另放的"]]);
});

test("在存着的全部对话里找字：几套配置存在同一处的只看一遍", async () => {
  const home = scratch();
  const env = { PI_CODING_AGENT_DIR: home };
  const dir = path.join(home, "sessions", "--work-demo--");
  fs.mkdirSync(dir, { recursive: true });
  const text = (text) => [{ type: "text", text }];
  const one = write(dir, "s1", "/work/demo", Date.UTC(2026, 0, 1), [user("u1", null, "修登录\n失败要重试", 1), assistant("a1", "u1", text("加了 Retry，重试 2 次"), "stop", 2)]);
  const flat = path.join(home, "flat");
  fs.mkdirSync(flat);
  // 另放在别处的那一套；只有工具里有的不算
  const tool = { type: "message", id: "r1", parentId: "u1", timestamp: at(2), message: { role: "toolResult", toolCallId: "c1", content: text("重试") } };
  write(flat, "s2", "/work/demo", Date.UTC(2026, 0, 2), [user("u1", null, "看看", 1), tool]);
  const ctxs = [{ env, program: "pi" }, { env, argv: ["pi", "--session-dir", flat], program: "pi" }];
  const find = (query) => requests["sessions.search"]({ ctxs, query, limit: 10, ms: 60000 });
  const { sessions: found, until } = await find("重试");
  assert.equal(until, undefined);
  assert.equal(found.length, 1);
  assert.equal(found[0].title, "修登录");
  assert.deepEqual(found[0].ref, { program: "pi", conversation: "s1", origin: { config_dir: home, cwd: "/work/demo" }, records: { file: one, dir } });
  assert.deepEqual(found[0].hits.map(({ item, role }) => [item, role]), [["u1", "user"], [found[0].hits[1].item, "assistant"]]);
  assert.equal((await find("RETRY")).sessions[0].hits.length, 1);
  assert.deepEqual((await find("看看")).sessions.map(({ ref }) => ref.conversation), ["s2"]);
});

test("在程序里换到别的对话（/resume）：照屏幕上重画的那几句认是哪个", () => {
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, "samples/1.2.0/idle-resumed.json"), "utf8"));
  const mark = marker(sample.screen);
  assert.equal(mark.kind, "resumed");
  assert.ok(mark.above.includes(" reply with the single word: beta"));
  // 新开对话的记号
  const fresh = JSON.parse(fs.readFileSync(path.join(__dirname, "samples/1.2.0/idle-new-session.json"), "utf8"));
  assert.equal(marker(fresh.screen).kind, "fresh");

  const dir = scratch();
  const one = write(dir, "one", "/work/demo", Date.UTC(2026, 0, 1), [user("u1", null, "reply with the single word: alpha", 1)]);
  const two = write(dir, "two", "/work/demo", Date.UTC(2026, 0, 2), [user("u1", null, "先说一句", 1), user("u2", "u1", "reply with the single word: beta", 2)]);
  assert.deepEqual(said(two, 3), ["先说一句", "reply with the single word: beta"]);
  const all = sessions.list(dir, "/work/demo");
  assert.equal(sessions.shown(all, mark.above, (file) => said(file, 3)).file, two);
  // 屏幕上没有哪个对话的话、两个对话最后一句一样：认不出
  assert.equal(sessions.shown(all, [" 别的"], (file) => said(file, 3)), null);
  assert.equal(sessions.shown(all, [" same"], () => ["same"]), null);

  // 认出来的照它；认不出的等它被写
  const run = { cwd: "/work/demo", argv: ["pi", "--session-dir", dir], env: {}, started: Date.UTC(2026, 0, 3), fresh: 0, switched: Date.now() + 60000, guess: two };
  assert.deepEqual(sessions.locate(run), { file: two, id: "two", sure: false });
  const blind = { ...run, guess: "" };
  assert.equal(sessions.locate(blind), null);
  fs.utimesSync(one, new Date(blind.switched + 1000), new Date(blind.switched + 1000));
  assert.deepEqual(sessions.locate(blind), { file: one, id: "one", sure: true });
  // 认过一次就定下来，别的对话后来被写了也不换
  fs.utimesSync(two, new Date(blind.switched + 2000), new Date(blind.switched + 2000));
  assert.equal(sessions.locate(blind).file, one);
});

test("在运行环境里起：指定会话号，带上配置目录；命令里写着接哪个对话的不再指定", () => {
  const dir = path.join(scratch(), "own");
  const ask = { ctx: { cwd: "/work/demo", env: { PI_CODING_AGENT_DIR: dir } }, runner: { key: "k1", cwd: "/work/demo" } };
  const fresh = plan({ ...ask, conversation: "c1" }, false);
  assert.deepEqual([fresh.argv, fresh.conversation], [["pi", "--session-id", "c1"], "c1"]);
  assert.deepEqual(fresh.mounts, [{ path: dir, mode: "rw", kind: "config" }]);
  assert.ok(fs.existsSync(dir));
  const again = plan({ ...ask, ctx: { ...ask.ctx, argv: ["pi", "--continue"] } }, false);
  assert.deepEqual([again.argv, again.conversation], [["pi", "--continue"], undefined]);
  assert.equal(plan({ ctx: ask.ctx }, false).mounts, undefined);
});

const say = (id, parentId, text, seconds) => assistant(id, parentId, [{ type: "text", text }], "stop", seconds);
const failed = (id, parentId, errorMessage, seconds) => ({ type: "message", id, parentId, timestamp: at(seconds), message: { role: "assistant", content: [], stopReason: "error", errorMessage } });
/** 程序去掉了 `targetId` 那条回答，要再来一次。 */
const redo = (id, parentId, targetId, seconds) => ({ type: "context_edit", id, parentId, timestamp: at(seconds), targetId, replacement: null });
/** 程序还开着、没停下时读。 */
const running = (file, last) => books.read(file, last ? { mode: "tail", gen: last.gen, tail: last.tail } : { mode: "open" }, false);
const fresh = (entries) => write(scratch(), "s1", "/work/demo", Date.UTC(2026, 0, 1), entries);

test("记录：在命令运行时按了停止，记成出错的也是停止", async () => {
  const stopped = await running(fresh([user("u1", null, "跑一下", 1), failed("a1", "u1", "This operation was aborted", 2)]));
  assert.deepEqual([stopped.items.map((item) => [item.kind, item.stop]), stopped.open_turn], [[["user", undefined], ["turn", "interrupted"]], false]);
});

test("记录：出错后自己重试，只写最后一次，带着试过几次", async () => {
  const error = "Anthropic API error (529): Overloaded";
  const file = fresh([user("u1", null, "跑一下", 1), failed("a1", "u1", error, 2), redo("e1", "a1", "a1", 2), failed("a2", "e1", error, 5), redo("e2", "a2", "a2", 5)]);
  // 等着再试：这一轮没完
  const waiting = await running(file);
  assert.deepEqual([waiting.items.map((item) => item.kind), waiting.open_turn], [["user"], true]);
  // 又不行，不再试了
  fs.appendFileSync(file, lines([failed("a3", "e2", error, 9)]));
  const over = await running(file, waiting);
  assert.deepEqual(over.items.map(({ kind, fail, retries, stop, ms }) => [kind, fail ?? stop, retries ?? ms]), [["error", "overloaded", 2], ["turn", "error", 8000]]);
  assert.deepEqual([over.items[0].text, over.open_turn, over.gen], [error, false, waiting.gen]);
  // 再说一句，次数从头数
  fs.appendFileSync(file, lines([user("u2", "a3", "再来", 20), failed("a4", "u2", "401 Unauthorized", 21)]));
  const more = await running(file, over);
  assert.deepEqual(more.items.map(({ kind, fail, retries, stop }) => [kind, fail ?? stop, retries]), [["user", undefined, undefined], ["error", "auth", undefined], ["turn", "auth", undefined]]);
});

test("记录：重试成了的，前面几次不写；等着再试时按了 Esc 的，写那次出错", async () => {
  const start = [user("u1", null, "跑一下", 1), failed("a1", "u1", "fetch failed", 2), redo("e1", "a1", "a1", 2)];
  const [made, left] = [fresh(start), fresh(start)];
  const [one, two] = [await running(made), await running(left)];
  fs.appendFileSync(made, lines([say("a2", "e1", "好了", 5)]));
  const over = await running(made, one);
  assert.deepEqual([over.items.map((item) => item.kind), over.gen], [["assistant", "turn"], one.gen]);
  assert.equal(over.items[1].stop, "done");
  // 停在输入框上一阵了，记录里再没有别的
  const stopped = await books.read(left, { mode: "tail", gen: two.gen, tail: two.tail }, true);
  assert.deepEqual(stopped.items.map(({ kind, fail, stop }) => [kind, fail ?? stop]), [["error", "network"], ["turn", "error"]]);
  assert.equal(stopped.open_turn, false);
  // 没停稳就当停了的：接着答了，从头再读一遍，那次出错不留
  fs.appendFileSync(left, lines([say("a2", "e1", "好了", 6)]));
  await running(left, stopped);
  assert.deepEqual((await running(left)).items.map((item) => item.kind), ["user", "assistant", "turn"]);
});

test("记录：出错归类", async () => {
  const kinds = [
    ["Anthropic API error (529): Overloaded", "overloaded"],
    ["429 {\"error\":{\"message\":\"Too many requests\"}}", "rate_limited"],
    ["You have hit your ChatGPT usage limit (plus plan). Try again in ~50 min.", "limit"],
    ["401 Incorrect API key provided", "auth"],
    ["prompt is too long: 210000 tokens > 200000 maximum", "context_full"],
    ["getaddrinfo ENOTFOUND api.example.com", "network"],
    ["500 Internal server error", "server"],
    ["Something odd", undefined],
  ];
  for (const [text, fail] of kinds) {
    const [, error] = (await read(fresh([user("u1", null, "跑一下", 1), failed("a1", "u1", text, 2)]))).items;
    assert.deepEqual([error.kind, error.text, error.fail], ["error", text, fail]);
    // 写着多久以后再试的
    assert.equal(error.resets, fail === "limit" ? Date.parse(at(2)) / 1000 + 50 * 60 : undefined, text);
  }
});

test("记录：干活时插的话算同一轮；答完了才轮到的另起一轮", async () => {
  const call = assistant("a1", "u1", [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "sleep 9" } }], "toolUse", 2);
  const file = fresh([user("u1", null, "跑一下", 1), call, answer("r1", "a1", "c1", [], 3), user("u2", "r1", "顺便看看这个", 4), say("a2", "u2", "都看了", 5), user("u3", "a2", "还有", 6), say("a3", "u3", "好", 7)]);
  const { items, info } = await read(file);
  assert.deepEqual(items.map((item) => [item.kind, item.turn]), [["user", 1], ["command", 1], ["user", 1], ["assistant", 1], ["turn", 1], ["user", 2], ["assistant", 2], ["turn", 2]]);
  assert.equal(info.turn, 2);
});

test("记录：人用 ! 运行的命令、命令的退出码", async () => {
  const bash = (id, parentId, more, seconds) => ({ type: "message", id, parentId, timestamp: at(seconds), message: { role: "bashExecution", command: "npm test", output: "", ...more } });
  const call = (id, parentId, seconds) => assistant(id, parentId, [{ type: "toolCall", id: `c-${id}`, name: "bash", arguments: { command: "npm test" } }], "toolUse", seconds);
  const back = (id, parentId, text, isError, seconds) => ({ type: "message", id, parentId, timestamp: at(seconds), message: { role: "toolResult", toolCallId: `c-${parentId}`, content: [{ type: "text", text }], isError } });
  const file = fresh([
    bash("b1", null, { output: "ok\n", exitCode: 0 }, 1),
    bash("b2", "b1", { output: "bad\n", exitCode: 3 }, 2),
    bash("b3", "b2", { cancelled: true, excludeFromContext: true }, 3),
    user("u1", "b3", "跑一下", 4),
    call("a1", "u1", 5),
    back("r1", "a1", "one failed\n\nCommand exited with code 3", true, 6),
    call("a2", "r1", 7),
    back("r2", "a2", "(no output)", false, 8),
    call("a3", "r2", 9),
    back("r3", "a3", "half\n\nCommand aborted", true, 10),
    call("a4", "r3", 11),
    back("r4", "a4", "Command timed out after 5 seconds", true, 12),
  ]);
  const { items } = await read(file);
  const commands = items.filter((item) => item.kind === "command");
  assert.deepEqual(commands.map(({ turn, status, exit, output }) => [turn, status, exit, output]), [
    [1, "done", 0, "ok\n"],
    [2, "failed", 3, "bad\n"],
    [3, "stopped", undefined, ""],
    [4, "failed", 3, "one failed"],
    [4, "done", 0, ""],
    [4, "stopped", undefined, "half\n\nCommand aborted"],
    [4, "failed", undefined, "Command timed out after 5 seconds"],
  ]);
  assert.deepEqual(items.filter((item) => item.kind === "turn").map((item) => item.turn), [1, 2, 3]);
  // 敲的那句也写出来，两个感叹号的是不交给模型的
  assert.deepEqual(items.filter((item) => item.kind === "user").map((item) => item.text), ["!npm test", "!npm test", "!!npm test", "跑一下"]);
});

test("记录：改文件照结果里的补丁写行号；读了哪几行；MCP 的工具", async () => {
  const tool = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
  const patch = "--- a.txt\n+++ a.txt\n@@ -9,3 +9,3 @@\n 九\n-十\n+拾\n 十一\n@@ -40 +40 @@\n-末\n+尾\n\\ No newline at end of file\n";
  const edited = answer("r1", "a1", "c1", [{ type: "text", text: "Successfully replaced 2 block(s)" }], 3);
  const file = fresh([
    user("u1", null, "改一下", 1),
    assistant("a1", "u1", [
      tool("c1", "edit", { path: "a.txt", edits: [{ oldText: "十", newText: "拾" }, { oldText: "末", newText: "尾" }] }),
      tool("c2", "read", { path: "a.txt", offset: 10, limit: 50 }),
      tool("c3", "read", { path: "a.txt", offset: 10 }),
      tool("c4", "read", { path: "a.txt" }),
      tool("c5", "mcp__issue_tracker__list_items", { state: "open" }),
    ], "toolUse", 2),
    { ...edited, message: { ...edited.message, details: { patch } } },
  ]);
  const { items } = await read(file);
  const [, edit, ...rest] = items;
  assert.deepEqual([edit.output, edit.files], ["", [{ path: "a.txt", op: "update", added: 2, removed: 2, hunks: [
    { old_start: 9, new_start: 9, lines: [" 九", "-十", "+拾", " 十一"] },
    { old_start: 40, new_start: 40, lines: ["-末", "+尾"] },
  ] }]]);
  assert.deepEqual(rest.map((item) => item.detail), ["10-59", "10-", "", undefined]);
  assert.deepEqual([rest[3].class, rest[3].target], ["mcp", "issue_tracker · list_items"]);
});

test("名字、技能：起了名字的用名字；用了技能的写成敲进去的样子", async () => {
  const skill = '<skill name="code-review" location="/s/code-review/SKILL.md">\nReferences are relative to /s/code-review.\n\n# Review\n</skill>\n\n看看登录\n第二行';
  const file = fresh([user("u1", null, skill, 1), say("a1", "u1", "好", 2)]);
  const first = await read(file);
  assert.equal(first.items[0].text, "/skill:code-review 看看登录\n第二行");
  assert.deepEqual([await title(file), first.info.title, said(file, 1)], ["/skill:code-review 看看登录", undefined, ["/skill:code-review 看看登录"]]);
  const named = (id, parentId, name) => ({ type: "session_info", id, parentId, timestamp: at(3), name });
  fs.appendFileSync(file, lines([named("n1", "a1", " 登录那件事 ")]));
  const more = await read(file, { mode: "tail", gen: first.gen, tail: first.tail });
  assert.deepEqual([await title(file), more.info.title, more.items], ["登录那件事", "登录那件事", []]);
  // 名字去掉了
  fs.appendFileSync(file, lines([named("n2", "n1", "")]));
  assert.equal(await title(file), "/skill:code-review 看看登录");
});

/** 一屏：输入框里是 `box` 几行，上下的横线照 `top`、`bottom` 写，最底下的状态行是 `status`。 */
function shot({ top = "", bottom = "", box = [""], status = "↑40 ↓20 3.5%/200k (auto)   m1 • medium", cols = 60, rows = 40 }) {
  const rule = (words) => (words === "" ? "─".repeat(cols) : words.padEnd(cols, "─"));
  const last = [rule(top), ...box, rule(bottom), "~/work/demo", status];
  const texts = [...Array(rows - last.length).fill(""), ...last];
  return { rev: 1, cols, rows, alt: true, title: "", cursor: { row: 0, col: 0, shown: false }, modes: {}, lines: texts.map((text) => ({ text })) };
}

test("输入框放不下、窗口很窄、贴了长文字", () => {
  const draft = (screen) => view(shot(screen)).draft;
  const box = ["三", "四", "五"];
  assert.deepEqual(draft({ box }), { state: "text", text: "三\n四\n五", lines: 3 });
  assert.deepEqual(draft({ box, top: "─── ↑ 2 more " }), { state: "partial", text: "三\n四\n五" });
  assert.deepEqual(draft({ box, bottom: "─── ↓ 1 more " }), { state: "partial", text: "三\n四\n五" });
  assert.deepEqual(draft({ box: ["[paste #1 +90 lines]"] }), { state: "folded", lines: 90 });
  assert.deepEqual(draft({ box: ["[paste #2 1234 chars]"] }), { state: "folded", chars: 1234 });
  // 干活时，字也可能滚出去
  const busy = view(shot({ box, top: "── ⠋ Working ─────── ↑ 2 more " }));
  assert.deepEqual([busy.busy, busy.progress, busy.draft.state], ["yes", { why: "work" }, "partial"]);
  // 窄得只剩转圈
  assert.equal(view(shot({ cols: 12, top: "───⠙", status: "m1 • low" })).busy, "yes");
  // 比输入框最高的还高：不是输入框
  assert.equal(view(shot({ box: Array(20).fill("话") })).screen, "unknown");
});

test("有话排着：按 Esc 退回输入框；框里有字的不做", () => {
  const above = [" Steering: 看看登录", " ↳ Alt+Q to edit all queued messages", ""];
  const push = (more, lines = above) => {
    const screen = shot({ top: "── ⠋ Working ─", ...more });
    const row = screen.lines.findIndex(({ text }) => /Working/.test(text) || /^─+$/.test(text));
    screen.lines.splice(row - lines.length, lines.length, ...lines.map((text) => ({ text })));
    return view(screen).push;
  };
  assert.deepEqual([push({}), push({ box: ["敲了一半"] }), push({}, ["", "", ""]), push({ top: "" })], ["esc", undefined, undefined, undefined]);
});

test("等着重试、压缩时的进度；上下文一共多大", () => {
  const busy = (top) => view(shot({ top })).progress;
  assert.deepEqual(busy("── ⠙ Retrying (2/3) in 4s... (escape to cancel) "), { why: "work", what: "Retrying (2/3)…" });
  assert.deepEqual(busy("── ⠙ Auto-compacting... (escape to cancel) "), { why: "compact" });
  const room = (status) => roomOf(shot({ status }));
  assert.deepEqual(["↑40 ↓20 3.5%/200k (auto)  m1 • low", "?/1.0M (auto)  m1 • low", "~/work  m1 • low"].map(room), [200_000, 1_000_000, 0]);
});

test("上下文一共多大从屏幕上补进对话的情况；停稳了的才当停着", async () => {
  const cwd = process.platform === "win32" ? "C:\\work\\demo" : "/work/demo";
  const env = { PI_CODING_AGENT_DIR: scratch() };
  const dir = sessions.sessionDir(cwd, [], env);
  fs.mkdirSync(dir, { recursive: true });
  const file = write(dir, "one", cwd, Date.UTC(2026, 0, 1), [user("u1", null, "跑一下", 1), failed("a1", "u1", "fetch failed", 2), redo("e1", "a1", "a1", 2)]);
  const where = { session: "t9", run: 1, bind: 1, serve: 1 };
  requests["session.open"]({ at: where, group: "session", ctx: { cwd, env }, argv: ["pi", "--session-id", "one"] });
  requests["session.open"]({ at: where, group: "screen", ctx: { cwd, env }, argv: ["pi", "--session-id", "one"] });
  const look = (top) => requests.view({ at: where, screen: shot({ top }) });
  const kinds = async () => (await requests["records.read"]({ at: where, mode: "open" })).items.map((item) => item.kind);
  look("── ⠙ Retrying (1/3) in 2s... (escape to cancel) ");
  assert.deepEqual(await kinds(), ["user"]);
  // 刚空下来，多半是转圈在换写法
  look("");
  assert.deepEqual(await kinds(), ["user"]);
  await new Promise((done) => setTimeout(done, 1600));
  look("");
  assert.deepEqual(await kinds(), ["user", "error", "turn"]);
  // 有用量的回答：补上一共多大
  fs.appendFileSync(file, lines([user("u2", "e1", "再来", 9), say("a2", "u2", "好", 10)]));
  assert.deepEqual((await requests["records.read"]({ at: where, mode: "open" })).info.context, { used: 1200, max: 200_000 });
  for (const group of ["session", "screen"]) notifications["session.close"]({ at: where, group });
});

test("带上 Kuai 的 MCP 服务：写成一个扩展", () => {
  const { insert, files } = requests["carry.apply"]({
    dir: path.join("home", "launch", "t1"),
    mcp: [
      { name: "a", type: "stdio", command: "npx", args: ["-y", "`${x}`"] },
      { name: "b", type: "http", url: "https://example.com/mcp" },
    ],
  });
  assert.deepEqual(insert, ["-e", files[0].path]);
  const { text } = files[0];
  const read = JSON.parse(text.slice(text.indexOf("= {") + 2, text.indexOf(";\nexport")));
  assert.deepEqual(read, { a: { command: "npx", args: ["-y", "`${x}`"], env: {} }, b: { url: "https://example.com/mcp", headers: {} } });
  assert.match(text, /console\.error\(`Kuai: \$\{name\}: \$\{err\}`\)/);
});
