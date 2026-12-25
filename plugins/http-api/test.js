// node --test plugins/http-api/test.js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { after, test } = require("node:test");

const { stand } = require("../../sdk/stand.js");
const { Board, shown } = require("./board.js");
const { Hooks, links } = require("./hooks.js");

const TOKEN = "k7Q2-m4";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "kuai-http-api-"));
after(() => {
  for (const name of fs.readdirSync(root)) fs.unlinkSync(path.join(root, name));
  fs.rmdirSync(root);
});

// 替身 kuai：记下叫它做什么，照 `answers.json` 答；`--watch` 的把 `watch.txt` 里的一行行放出来，读到 `end` 退出。
// 起它的那一步在插件的进程里换掉。
fs.writeFileSync(
  path.join(root, "fake.js"),
  `const fs = require("fs"), path = require("path");
const args = process.argv.slice(2).filter((one) => one !== "--json");
const file = (name) => path.join(__dirname, name);
const input = args.includes("-") || args.includes("--stdin") ? fs.readFileSync(0, "utf8") : "";
if (args.includes("--watch")) {
  let at = 0;
  setInterval(() => {
    const lines = fs.readFileSync(file("watch.txt"), "utf8").split("\\n").slice(0, -1);
    for (; at < lines.length; at += 1) {
      if (lines[at] === "end") { console.error("kuai: host is offline"); process.exit(1); }
      console.log(lines[at]);
    }
  }, 20);
} else {
  fs.appendFileSync(file("calls.txt"), JSON.stringify(input ? [...args, input] : args) + "\\n");
  const said = JSON.parse(fs.readFileSync(file("answers.json"), "utf8"))[args.join(" ")];
  if (said?.error) { console.error("kuai: " + said.error); process.exit(1); }
  if (said) console.log(JSON.stringify(said));
}`,
);
fs.writeFileSync(
  path.join(root, "swap.js"),
  `const child = require("child_process"), { spawn } = child;
child.spawn = (file, args, options) => (file === process.env.KUAI_BIN ? spawn(process.execPath, [${JSON.stringify(path.join(root, "fake.js"))}, ...args], options) : spawn(file, args, options));`,
);
const answers = (all) => fs.writeFileSync(path.join(root, "answers.json"), JSON.stringify(all));
const calls = () => {
  const file = path.join(root, "calls.txt");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.writeFileSync(file, "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
};
fs.writeFileSync(path.join(root, "watch.txt"), "");

/** 一个没人用的端口。 */
const free = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function start(settings = {}) {
  const port = await free();
  // 在 Windows 上 `kuai` 要是一个找得到的文件
  const one = stand(["-r", path.join(root, "swap.js"), path.join(__dirname, "main.js")], { env: { KUAI_BIN: process.execPath } });
  const hello = await one.hello({ token: TOKEN, port, lan: false, control: true, method: "POST", ...settings });
  const ask = (method, at, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port, method, path: at, headers: { Authorization: `Bearer ${TOKEN}`, ...headers } }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (some) => (text += some)).on("end", () => resolve([response.statusCode, JSON.parse(text)]));
      });
      request.on("error", reject).end(body);
    });
  const push = (...events) => one.call("events.push", { events: events.map(([id, state, more]) => ({ kind: "session", at: Date.now(), host: "pc", state, session: { id, name: `会话 ${id}`, program: "claude", cwd: "/app", ...more } })) });
  return { ...one, hello, port, ask, push };
}

test("口令、路径、方法不对的说清楚；没开控制的只能看", async () => {
  const { ask, end, push } = await start({ control: false });
  await push(["t1", "running"]);
  for (const wrong of ["", TOKEN, "Bearer", "Bearer k7Q2", `Basic ${TOKEN}`]) assert.deepEqual(await ask("GET", "/state", undefined, { Authorization: wrong }), [401, { error: "unauthorized" }]);
  assert.deepEqual(await ask("GET", "/none"), [404, { error: "no such path" }]);
  assert.deepEqual(await ask("GET", "/%E0%A4%A"), [400, { error: "bad path" }]);
  assert.deepEqual(await ask("POST", "/state"), [405, { error: "use GET" }]);
  assert.deepEqual(await ask("GET", "/sessions/t1/cancel"), [405, { error: "use POST" }]);
  assert.deepEqual(await ask("POST", "/sessions/t1/cancel"), [403, { error: "control is off in the plugin's settings" }]);
  assert.deepEqual(await ask("GET", "//?a=1"), [200, { name: "kuai", host: os.hostname(), control: false }]);
  assert.deepEqual(await ask("GET", "/state"), [200, { state: "running", waiting: 0, running: 1, idle: 0, asleep: 0 }]);
  assert.deepEqual(calls(), []);
  assert.equal(await end(), 0);
});

test("刚起来还不知道有哪些会话：问的先等着，另一台主机先来也不往外说", async () => {
  const lamp = await target();
  fs.writeFileSync(path.join(root, "watch.txt"), `${JSON.stringify({ items: [{ term: "t1", program: "codex", state: "idle" }] })}\n`);
  const { ask, end, push } = await start({ hosts: "开发机", on_waiting: `${lamp.url}/w`, on_idle: `${lamp.url}/i` });
  let answered = false;
  const state = ask("GET", "/state").finally(() => (answered = true));
  assert.equal((await ask("GET", "/"))[0], 200);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual([answered, lamp.got], [false, []]);
  await push(["t1", "waiting"]);
  assert.deepEqual((await state)[1].state, "waiting");
  assert.equal((await lamp.next())[1], "/w");
  assert.equal((await ask("GET", "/sessions"))[1].sessions.length, 2);
  fs.writeFileSync(path.join(root, "watch.txt"), "");
  lamp.close();
  assert.equal(await end(), 0);
  // 没人来说的：过一阵就是一个都没有
  const alone = await start();
  assert.equal((await alone.ask("GET", "/state"))[1].state, "idle");
  assert.equal(await alone.end(), 0);
});

test("状态变了推给连着的；没有 AI 程序的不算，结束了的说一声", async () => {
  const { ask, end, port, push } = await start();
  await push(["t1", "idle"], ["t2", "waiting", { name: "修登录" }], ["t3", "idle", { program: undefined }]);
  const [status, { sessions }] = await ask("GET", "/sessions");
  assert.equal(status, 200);
  assert.deepEqual(sessions.map(({ id, name, state, program }) => [id, name, state, program]), [
    ["t1", "会话 t1", "idle", "claude"],
    ["t2", "修登录", "waiting", "claude"],
  ]);
  assert.ok(sessions[0].seconds < 60 && Date.parse(sessions[0].since) <= Date.now());

  const got = [];
  let more = () => {};
  const request = http.get({ host: "127.0.0.1", port, path: "/events", headers: { Authorization: `Bearer ${TOKEN}` } }, (response) => {
    let rest = "";
    response.setEncoding("utf8").on("data", (some) => {
      const parts = (rest + some).split("\n\n");
      rest = parts.pop();
      for (const part of parts) {
        const [, event, data] = /^event: (.*)\ndata: (.*)$/.exec(part);
        const one = JSON.parse(data);
        got.push(event === "state" ? one.state : `${one.id} ${one.state}`);
      }
      more();
    });
  });
  const until = async (n) => {
    while (got.length < n) await new Promise((resolve) => (more = resolve));
    return got.splice(0);
  };
  assert.deepEqual(await until(3), ["waiting", "t1 idle", "t2 waiting"]);
  await push(["t2", "running"]);
  assert.deepEqual(await until(2), ["t2 running", "running"]);
  // 换了名字、状态没变：只说这个会话
  await push(["t2", "running", { name: "修好了" }]);
  await push(["t1", "idle", { program: undefined }], ["t2", "closed"]);
  assert.deepEqual(await until(4), ["t2 running", "t1 closed", "t2 closed", "idle"]);
  request.destroy();
  assert.equal(await end(), 0);
});

test("停止、发消息、运行任务；只发给对话", async () => {
  const chats = { items: [{ term: "t1", talk: {} }, { term: "t2", slept: {} }] };
  answers({
    "session list --kind chat": chats,
    "task list": { items: [{ id: "task1", name: "每日巡检", enabled: true, prompt: "不给看" }, { id: "task2", name: "同名", enabled: true }, { id: "task3", name: "同名", enabled: false }] },
    "task run task1": { id: "r4", term: "t9", outcome: "running" },
    "task run task2": { error: "Repository not found" },
    "session cancel t3": { error: "For chats only" },
    quota: { accounts: [{ program: "claude", name: "Claude", homes: ["~/x"], windows: [{ span: "5h", used: 41 }], read: "now" }] },
  });
  const { ask, end, push } = await start();
  await push(["t1", "running", { name: "修登录" }], ["t2", "asleep"], ["t3", "running"], ["t4", "waiting"]);
  calls();
  assert.deepEqual(await ask("POST", "/sessions/t1/cancel"), [200, { stopped: ["t1"] }]);
  assert.deepEqual(await ask("POST", "/sessions/all/cancel"), [200, { stopped: ["t1"], failed: [{ id: "t3", error: "For chats only" }] }]);
  assert.deepEqual(await ask("POST", "/sessions/t9/cancel"), [404, { error: "no such session" }]);
  assert.deepEqual(calls().map((one) => one.join(" ")).sort(), ["session cancel t1", "session cancel t1", "session cancel t3"]);

  const json = { "Content-Type": "application/json" };
  const list = ["session", "list", "--kind", "chat"];
  assert.deepEqual(await ask("POST", `/sessions/${encodeURIComponent("修登录")}/send`, "继续"), [200, { sent: "t1" }]);
  assert.deepEqual(calls(), [list, ["api", "chat.send", "-", '{"id":"t1","text":"继续"}']]);
  assert.deepEqual(await ask("POST", "/sessions/t2/send", '{"text":"接着做"}', json), [200, { sent: "t2" }]);
  assert.deepEqual(calls(), [list, ["session", "send", "t2", "--stdin", "接着做"]]);
  assert.deepEqual(await ask("POST", "/sessions/t3/send", "rm -rf /"), [409, { error: "not a chat" }]);
  assert.deepEqual(calls(), [list]);
  for (const [body, headers] of [["  "], ["{}", json], ["{", json], ['{"text":1}', json]]) assert.deepEqual(await ask("POST", "/sessions/t1/send", body, headers), [400, { error: "no text" }]);
  assert.deepEqual(await ask("POST", "/sessions/t1/send", "x".repeat(70_000)), [413, { error: "too large" }]);
  assert.deepEqual(calls(), []);

  assert.deepEqual(await ask("GET", "/tasks"), [200, { tasks: [{ id: "task1", name: "每日巡检", enabled: true }, { id: "task2", name: "同名", enabled: true }, { id: "task3", name: "同名", enabled: false }] }]);
  assert.deepEqual(await ask("POST", `/tasks/${encodeURIComponent("每日巡检")}/run`), [200, { run: "r4", session: "t9" }]);
  assert.deepEqual(await ask("POST", `/tasks/${encodeURIComponent("同名")}/run`), [409, { error: "several tasks have this name" }]);
  assert.deepEqual(await ask("POST", "/tasks/task2/run"), [502, { error: "Repository not found" }]);
  assert.deepEqual(await ask("POST", "/tasks/x/run"), [404, { error: "no such task" }]);
  calls();
  for (let i = 0; i < 2; i += 1) assert.deepEqual(await ask("GET", "/quota"), [200, { accounts: [{ program: "claude", name: "Claude", windows: [{ span: "5h", used: 41 }], read: "now" }] }]);
  assert.deepEqual(calls(), [["quota"]]);
  assert.equal(await end(), 0);
});

/** 收请求的：`next()` 是下一个 `[方法, 路径, 内容]`；`fail` 是还要回几次错。 */
function target(fail = 0) {
  const got = [];
  const waiting = [];
  const server = http.createServer((request, response) => {
    let text = "";
    request.on("data", (some) => (text += some)).on("end", () => {
      response.writeHead(fail-- > 0 ? 503 : 200).end("ok");
      const one = [request.method, request.url, text ? JSON.parse(text) : null, request.headers];
      if (waiting.length > 0) waiting.shift()(one);
      else got.push(one);
    });
  });
  const next = () => (got.length > 0 ? Promise.resolve(got.shift()) : new Promise((resolve) => waiting.push(resolve)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, next, got, close: () => (server.closeAllConnections?.(), server.close()) })));
}

test("状态变了请求填的网址，带着是哪几个会话；没变的不重复请求", async () => {
  const lamp = await target();
  const { end, push } = await start({ on_waiting: `${lamp.url}/win&PL=1\n`, on_running: `${lamp.url}/win&PL=2\n${lamp.url}/also` });
  await push(["t1", "running"], ["t2", "idle"]);
  const [method, , body] = await lamp.next();
  assert.deepEqual([method, body.state, body.running, body.host, body.sessions.map(({ id }) => id)], ["POST", "running", 1, os.hostname(), ["t1"]]);
  await lamp.next();
  await push(["t2", "running"]);
  await push(["t1", "waiting"]);
  const [, at, then] = await lamp.next();
  assert.deepEqual([at, then.state, then.waiting, then.running], ["/win&PL=1", "waiting", 1, 1]);
  assert.deepEqual(lamp.got, []);
  lamp.close();
  assert.equal(await end(), 0);
});

test("没送成的再试；状态又变了的不送旧的", async () => {
  const lamp = await target(2);
  const hooks = new Hooks({ waiting: [`${lamp.url}/w`], running: [`${lamp.url}/r`], idle: [] }, "GET", [10]);
  hooks.set("waiting", {});
  for (let i = 0; i < 3; i += 1) assert.deepEqual((await lamp.next()).slice(0, 3), ["GET", "/w", null]);
  lamp.close();
  const down = `http://127.0.0.1:${await free()}/x`;
  const other = new Hooks({ waiting: [down], running: [], idle: [] }, "POST", [10]);
  other.set("waiting", {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  other.set("running", {});
  assert.throws(() => links("wled.local/win"), { message: "网址无效：wled.local/win。应以 http:// 或 https:// 开头" });
  assert.throws(() => links("ftp://a/b"), /网址无效/);
  assert.deepEqual(links(" http://a/b\r\n\nhttps://c "), ["http://a/b", "https://c"]);
});

test("别的主机上的：一行是那台现在的全部，编号带着主机名", async () => {
  answers({ "--host 开发机 session list --kind chat": { items: [{ term: "t1", talk: {} }] } });
  const { ask, end, push } = await start({ hosts: "开发机；" });
  await push(["t1", "idle"]);
  const line = (...items) => fs.appendFileSync(path.join(root, "watch.txt"), `${JSON.stringify({ items })}\n`);
  const item = { term: "t1", label: "跑测试", program: "codex", cwd: "/srv", talk: {}, work_ms: 5_000 };
  const until = async (state) => {
    for (;;) {
      const [, now] = await ask("GET", "/state");
      if (now.state === state) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  line({ ...item, state: "waiting" }, { term: "t2", label: "bash", program: "", state: "idle" });
  await until("waiting");
  const [, { sessions }] = await ask("GET", "/sessions");
  assert.deepEqual(sessions.map(({ id, host, name }) => [id, host, name]), [["t1", "pc", "会话 t1"], ["开发机:t1", "开发机", "跑测试"]]);
  assert.ok(sessions[1].seconds >= 5);
  calls();
  assert.equal((await ask("POST", `/sessions/${encodeURIComponent("开发机:t1")}/send`, "继续"))[0], 200);
  assert.deepEqual(calls().map((one) => one.slice(0, 2)), [["--host", "开发机"], ["--host", "开发机"]]);
  line();
  await until("idle");
  assert.equal(await end(), 0);
});

test("看屏幕猜的，好一阵没有输出就算停了；状态没变的时刻照原来的", () => {
  const seen = [];
  const board = new Board(({ id, state }) => seen.push(`${id} ${state}`));
  const items = [{ term: "t1", program: "agy", state: "running" }, { term: "t2", program: "claude", state: "running", hook: "working" }];
  board.replace("a", items, false, 1_000);
  board.replace("a", items, false, 9_000);
  assert.deepEqual(shown(board.all.get("a:t1"), 11_000), { id: "a:t1", host: "a", name: undefined, program: "agy", cwd: undefined, state: "running", since: "1970-01-01T00:00:01.000Z", seconds: 10 });
  board.replace("a", items, true, 20_000);
  board.replace("a", [], false, 30_000);
  assert.deepEqual(seen, ["a:t1 running", "a:t2 running", "a:t1 idle", "a:t1 closed", "a:t2 closed"]);
});

test("口令是中文的也认；照 UTF-8 的字节比", async () => {
  const { ask, end, push } = await start({ token: "口令" });
  await push();
  const with_ = (text) => ({ Authorization: Buffer.from(`Bearer ${text}`).toString("latin1") });
  assert.equal((await ask("GET", "/state", undefined, with_("口令")))[0], 200);
  assert.equal((await ask("GET", "/state", undefined, with_("口今")))[0], 401);
  assert.equal(await end(), 0);
});

test("网址里带账号密码的换成请求头；没送成的，日志里没有密码", async () => {
  const lamp = await target();
  const at = lamp.url.replace("http://", "http://admin:p%40ss%E5%8F%A3%E4%BB%A4@");
  const { end, errors, push } = await start({ on_waiting: `${at}/on?turn=on`, on_idle: "http://admin:p%40ss%E5%8F%A3%E4%BB%A4@127.0.0.1:1/off" });
  await push(["t1", "waiting"]);
  const [, at_, , headers] = await lamp.next();
  assert.equal(at_, "/on?turn=on");
  assert.equal(headers.authorization, `Basic ${Buffer.from("admin:p@ss口令").toString("base64")}`);
  await push(["t1", "idle"]);
  while (!errors().includes("127.0.0.1:1")) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!/p%40ss|p@ss/.test(errors()), errors());
  lamp.close();
  assert.equal(await end(), 0);
});

test("重名的会话要写编号", async () => {
  const { ask, end, push } = await start();
  await push(["t1", "idle", { name: "网站" }], ["t2", "idle", { name: "网站" }]);
  const said = { error: "several sessions have this name" };
  assert.deepEqual(await ask("POST", `/sessions/${encodeURIComponent("网站")}/cancel`), [409, said]);
  assert.deepEqual(await ask("POST", "/sessions/t3/cancel"), [404, { error: "no such session" }]);
  assert.equal(await end(), 0);
});

test("连着却一直不读的断开，不攒在内存里", async () => {
  const { ask, end, port, push } = await start();
  await push(["t1", "idle"]);
  const socket = net.connect(port, "127.0.0.1").on("error", () => {}).pause();
  socket.write(`GET /events HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
  const cwd = "x".repeat(100_000);
  for (let at = 0; at < 300; at += 1) await push(["t1", at % 2 ? "idle" : "running", { cwd }]);
  let got = 0;
  const closed = new Promise((resolve) => socket.on("close", () => resolve(true)).on("data", (some) => (got += some.length)).resume());
  assert.ok(await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 10_000).unref())]), "没断开");
  assert.ok(got < 250 * cwd.length, `${got}`);
  assert.equal((await ask("GET", "/state"))[0], 200);
  assert.equal(await end(), 0);
});

test("没填口令的不开端口；端口不对、被占用、网址不对的起不来，写明为什么", async () => {
  const bare = await start({ token: "" });
  await assert.rejects(bare.ask("GET", "/state"), { code: "ECONNREFUSED" });
  assert.equal(await bare.end(), 0);
  const said = async (settings) => {
    const { hello, end } = await start(settings);
    await end();
    return hello.error.message;
  };
  assert.equal(await said({ port: 70_000 }), "端口应为 1～65535 的整数");
  assert.equal(await said({ on_idle: "lamp" }), "网址无效：lamp。应以 http:// 或 https:// 开头");
  const taken = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => taken.on("listening", resolve));
  const { port } = taken.address();
  assert.equal(await said({ port }), `端口 ${port} 已被占用`);
  taken.close();
});
