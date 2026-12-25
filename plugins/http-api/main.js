// 给灯、按键、屏幕和脚本用的 HTTP 接口：查会话的状态和额度，停止、发消息、运行任务；状态变了推给连着的，也
// 请求用户填的网址。不能替人批准：在等确认的到 Kuai 里处理。
"use strict";

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const http = require("node:http");
const os = require("node:os");
const readline = require("node:readline");

const { codes, fail, log, run, serve, settings } = require("./kuai.js");
const { Board, QUIET, shown } = require("./board.js");
const { Hooks, links } = require("./hooks.js");

/** 收的内容最多这么大 */
const BODY = 64 << 10;
/** 隔这么久给连着 `/events` 的发一行注释，断了的才看得出来 */
const BEAT = 20_000;
/** 连着 `/events` 却一直不读的，攒到这么多就断开 */
const BACKLOG = 1 << 20;
/** 额度读一次用这么久 */
const FRESH = 60_000;
/** 另一台主机断开这么久还没连上，才当它的会话没了 */
const GRACE = 30_000;
/** 刚起来时等这么久：还没人来说有哪些会话，就是一个都没有 */
const FIRST = 3_000;

/** 连着 `/events` 的 */
const listeners = new Set();
const board = new Board((one) => tell("session", shown(one)));
let hooks = null;

/** 知道这台主机上有哪些会话了：在这以前问的先等着，也不往外说，不把还不知道当成没有 */
let ready = false;
let know;
const known = new Promise((resolve) => (know = resolve));

const wrong = (message, en) => fail(message, { code: codes.BAD_PARAMS, en });
/** 回给设备的错 */
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function write(text, to = listeners) {
  for (const response of to) {
    response.write(text);
    if (response.writableLength > BACKLOG) response.destroy();
  }
}

const tell = (event, data, to) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, to);

/** 上次说的合起来的状态 */
let said = "";
/** 收完一批以后：合起来的状态变了就说。 */
function settle() {
  if (!ready) return;
  const now = board.summary();
  const text = JSON.stringify(now);
  if (text === said) return;
  said = text;
  tell("state", now);
  hooks?.set(now.state, { ...now, host: os.hostname(), sessions: [...board.all.values()].filter(({ state }) => state === now.state).map((one) => shown(one)) });
}

/** 这台主机上的都说过一遍了。 */
function begin() {
  ready = true;
  settle();
  know();
}

// ---------- 经 kuai 做的 ----------

const kuaiEnv = { KUAI_LANG: "en" };

async function kuai(host, args, input) {
  const at = host ? ["--host", host] : [];
  const done = await run(process.env.KUAI_BIN, ["--json", ...at, ...args], { input, timeout: 60_000, env: kuaiEnv });
  if (done.code !== 0) throw new Refusal(502, done.stderr.trim().split("\n").at(-1).replace(/^kuai: /, "") || "failed");
  return done.stdout.trim() ? JSON.parse(done.stdout) : null;
}

/** `which` 说的会话：它的编号，和在哪台主机（这一台是空的）。 */
function session(which) {
  const found = board.find(which);
  if (found.length === 0) throw new Refusal(404, "no such session");
  if (found.length > 1) throw new Refusal(409, "several sessions have this name");
  const [one] = found;
  const far = one.id.lastIndexOf(":");
  return { ...one, term: one.id.slice(far + 1), at: one.id.slice(0, Math.max(0, far)) };
}

const stop = ({ at, term }) => kuai(at, ["session", "cancel", term]);

/** 停止这一轮。全部停止的只停在工作的：等确认的停不了，要到 Kuai 里处理；有停不了的照样停别的。 */
async function cancel(which) {
  if (which !== "all") {
    const one = session(which);
    await stop(one);
    return { stopped: [one.id] };
  }
  const picked = [...board.all.values()].filter(({ state }) => state === "running").map(({ id }) => session(id));
  const results = await Promise.allSettled(picked.map(stop));
  const stopped = picked.filter((_, at) => results[at].status === "fulfilled").map(({ id }) => id);
  const failed = picked.flatMap(({ id }, at) => (results[at].status === "rejected" ? [{ id, error: results[at].reason.message }] : []));
  return { stopped, failed };
}

/** 只发给对话：普通终端里打的字会被当成命令运行。 */
async function send(which, body, type) {
  const { id, term, at } = session(which);
  let text = body;
  if (/\bjson\b/i.test(type ?? "")) {
    try {
      text = JSON.parse(body)?.text;
    } catch {
      text = undefined;
    }
  }
  if (typeof text !== "string" || !text.trim()) throw new Refusal(400, "no text");
  const { items } = await kuai(at, ["session", "list", "--kind", "chat"]);
  const now = items.find((one) => one.term === term);
  if (!now) throw new Refusal(409, "not a chat");
  if (now.slept) await kuai(at, ["session", "send", term, "--stdin"], text);
  else await kuai(at, ["api", "chat.send", "-"], JSON.stringify({ id: term, text }));
  return { sent: id };
}

let quotaRead = { at: 0, work: null };
function quota() {
  if (Date.now() - quotaRead.at > FRESH) {
    const work = kuai("", ["quota"]).then(({ accounts }) => ({ accounts: accounts.map(({ program, name, plan, windows = [], read }) => ({ program, name, plan, windows, read })) }));
    quotaRead = { at: Date.now(), work };
    work.catch(() => (quotaRead.at = 0));
  }
  return quotaRead.work;
}

const tasks = async () => (await kuai("", ["task", "list"])).items.map(({ id, name, enabled }) => ({ id, name, enabled }));

async function runTask(which) {
  const all = await tasks();
  const same = all.filter(({ id }) => id === which);
  const found = same.length > 0 ? same : all.filter(({ name }) => name === which);
  if (found.length === 0) throw new Refusal(404, "no such task");
  if (found.length > 1) throw new Refusal(409, "several tasks have this name");
  const { id, term } = await kuai("", ["task", "run", found[0].id]);
  return { run: id, session: term };
}

// ---------- 接口 ----------

async function events(response) {
  await known;
  if (response.destroyed) return;
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  tell("state", board.summary(), [response]);
  for (const one of board.all.values()) tell("session", shown(one), [response]);
  listeners.add(response);
  response.on("close", () => listeners.delete(response));
}

/** 要先知道有哪些会话的。 */
const afterwards = (work) => (...args) => known.then(() => work(...args));

/** 方法、路径里的几段（`*` 是任意一段）、做什么。改东西的要开了「允许控制」。 */
const ROUTES = [
  ["GET", "", () => ({ name: "kuai", host: os.hostname(), control: settings.control === true })],
  ["GET", "state", afterwards(() => board.summary())],
  ["GET", "sessions", afterwards(() => ({ sessions: [...board.all.values()].map((one) => shown(one)) }))],
  ["POST", "sessions/*/cancel", afterwards(([, which]) => cancel(which))],
  ["POST", "sessions/*/send", afterwards(([, which], body, type) => send(which, body, type))],
  ["GET", "quota", quota],
  ["GET", "tasks", async () => ({ tasks: await tasks() })],
  ["POST", "tasks/*/run", ([, which]) => runTask(which)],
  ["GET", "events", null],
];

const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest();

/** 口令对不对。比摘要：花的时间看不出对了几个字。 */
function allowed(request) {
  const given = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
  // 请求头是一个字节一个字读进来的，中文口令要拼回原来的字节再比
  return crypto.timingSafeEqual(digest(Buffer.from(given, "latin1")), digest(Buffer.from(settings.token)));
}

/** 路径里的几段；写得不对的抛错。 */
function partsOf(url) {
  const path = url.replace(/^https?:\/\/[^/?#]*/i, "").split(/[?#]/)[0];
  try {
    return path.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new Refusal(400, "bad path");
  }
}

async function bodyOf(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > BODY) throw new Refusal(413, "too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function answer(request, response) {
  if (!allowed(request)) throw new Refusal(401, "unauthorized");
  const parts = partsOf(request.url);
  const fits = ROUTES.filter(([, path]) => {
    const wanted = path.split("/").filter(Boolean);
    return wanted.length === parts.length && wanted.every((part, at) => part === "*" || part === parts[at]);
  });
  if (fits.length === 0) throw new Refusal(404, "no such path");
  const found = fits.find(([method]) => method === request.method);
  if (!found) throw new Refusal(405, `use ${fits[0][0]}`);
  const [method, , work] = found;
  if (!work) return events(response);
  if (method === "POST" && settings.control !== true) throw new Refusal(403, "control is off in the plugin's settings");
  const body = await bodyOf(request);
  return reply(response, 200, await work(parts, body, request.headers["content-type"]));
}

function reply(response, status, body) {
  const text = `${JSON.stringify(body)}\n`;
  // 写明长度：不写的话分块发，有的小设备读不了
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
  response.end(text);
}

function listen(port, lan) {
  const server = http.createServer((request, response) => {
    answer(request, response).catch((err) => {
      if (!(err instanceof Refusal)) log(`${request.method} ${request.url}`, err);
      if (response.headersSent) return response.destroy();
      // 没收完的不收了
      if (!request.complete) response.setHeader("Connection", "close");
      reply(response, err.status ?? 500, { error: err.message });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      const [why, en] = { EADDRINUSE: ["已被占用", "is in use"], EACCES: ["不允许使用", "is not allowed"] }[err.code] ?? [`无法监听：${err.message}`, `cannot be used: ${err.message}`];
      reject(fail(`端口 ${port} ${why}`, { en: `Port ${port} ${en}` }));
    });
    server.listen(port, lan ? undefined : "127.0.0.1", resolve);
  });
}

// ---------- 其他主机 ----------

/** 一直看着 `host` 上的会话：每变一次来一行，是现在的全部。断了隔一阵再连。 */
function follow(host) {
  let wait = 5_000;
  let last = "";
  let gone = null;
  const start = () => {
    const child = spawn(process.env.KUAI_BIN, ["--json", "--host", host, "session", "list", "--watch"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, ...kuaiEnv } });
    let still = null;
    let why = "";
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      const { items } = JSON.parse(line);
      clearTimeout(gone);
      clearTimeout(still);
      wait = 5_000;
      last = "";
      board.replace(host, items);
      settle();
      still = setTimeout(() => (board.replace(host, items, true), settle()), QUIET);
    });
    child.stderr.setEncoding("utf8").on("data", (text) => (why = (why + text).slice(-2_000)));
    child.on("error", (err) => (why = err.message));
    child.on("close", () => {
      clearTimeout(still);
      why = why.trim().split("\n").at(-1);
      if (why !== last) log(`${host}: ${why}`);
      last = why;
      clearTimeout(gone);
      gone = setTimeout(() => (board.replace(host, []), settle()), GRACE);
      setTimeout(start, wait);
      wait = Math.min(wait * 2, 300_000);
    });
  };
  start();
}

serve(
  {
    "events.push"({ events: batch }) {
      board.push(batch);
      begin();
    },
  },
  {
    async start() {
      const { token, port, lan, hosts, method } = settings;
      // 刚装上、还没填口令：不开端口，填了会重新起
      if (!token) return log("未填写口令，未监听端口");
      if (!(Number.isInteger(port) && port >= 1 && port <= 65535)) throw wrong("端口应为 1～65535 的整数", "The port must be a whole number from 1 to 65535");
      const to = Object.fromEntries(["waiting", "running", "idle"].map((state) => [state, links(settings[`on_${state}`])]));
      await listen(port, lan === true);
      setInterval(() => write(": \n\n"), BEAT);
      hooks = new Hooks(to, method === "GET" ? "GET" : "POST");
      for (const host of new Set((hosts ?? "").split(/[;；\n]/).map((name) => name.trim()).filter(Boolean))) follow(host);
      setTimeout(begin, FIRST);
    },
  },
);
