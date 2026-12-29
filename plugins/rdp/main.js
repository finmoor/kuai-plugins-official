// Windows 远程桌面：网页里的 IronRDP 说 RDP，这里替它连上、做 TLS 握手（见 rdp.js），之后两头来回转。
"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const { codes, fail, load, log, notify, save, serve, webPage, webSocket } = require("./kuai.js");
const { CODES, accepted, codeOf, dial, refused, request, why } = require("./rdp.js");

const PAGE = path.join(__dirname, "page");
const TYPES = { ".css": "text/css", ".html": "text/html", ".js": "text/javascript" };
/** 网页给的头一个包最大这么多 */
const FIRST = 65_536;

/** 开着的，按 key */
const open = new Map();

/** `address` 是说给人看的、记服务器证书用的：经跳板机时 `values` 里的是本机的。 */
function target(values, address) {
  const host = values.host.trim().replace(/^\[|\]$/g, "");
  const { port } = values;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw fail("端口须为 1～65535 的整数", { code: codes.BAD_PARAMS, en: "The port must be a whole number from 1 to 65535" });
  }
  const name = address || `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
  return { ...values, host, port, name, server: server(name), user: (values.user ?? "").trim() };
}

/** 说给人看的地址里的那台服务器，`主机:端口`：证书按它记，和用哪个账号登录无关。没填端口的是 3389。 */
function server(name) {
  const at = name.slice(name.lastIndexOf("@") + 1);
  if (net.isIPv6(at)) return `[${at}]:3389`;
  return /:\d+$/.test(at) ? at : `${at}:3389`;
}

/** 连不上的写成给人看的。 */
async function plain(to, signal, work) {
  try {
    return await work();
  } catch (err) {
    if (signal.aborted || typeof err.code === "number") throw err;
    const [zh, en] = why(err);
    throw fail(`无法连接 ${to.name}：${zh}`, { en: `Could not connect to ${to.name}: ${en}` });
  }
}

/** 记着的证书指纹里有没有它：`{fingerprint, known, changed}`。 */
function judge(to, fingerprint) {
  const was = load("servers.json", {})[to.server];
  return { fingerprint, known: was === fingerprint, changed: Boolean(was) && was !== fingerprint };
}

/** 一条连接的网页。 */
async function show(key, to, lang) {
  const zh = lang !== "en";
  let reason = "";
  /** 上次连的时候服务器给的证书，等用户核对 */
  let shown;
  /** 登录好了、远程那边结束了，网页会说一声 */
  let mark = () => {};

  /** 网页的 `ws`：一条到服务器的连接，两头来回转。 */
  async function relay(req, socket, head) {
    const web = webSocket(req, socket, head);
    if (!web) return;
    let gone = false;
    web.on("close", () => (gone = true)).on("error", () => {});
    // 网页走了：数据堵着时 `web` 的 close 要等读完才来
    socket.on("close", () => (gone = true));
    const state = (state, text = "") => open.get(key) === page && notify("connect.state", { key, state, text });
    let now;
    try {
      const asked = await first(web);
      now = await dial(to, asked.x224);
      shown = judge(to, now.fingerprint);
      if (!shown.known) {
        now.socket.destroy();
        return web.end(refused(CODES.untrusted));
      }
      now.rest = asked.rest;
    } catch (err) {
      reason = why(err)[zh ? 0 : 1];
      state("down", reason);
      return web.end(refused(codeOf(err)));
    }
    const { socket: far } = now;
    if (gone) return far.destroy();
    reason = "";
    mark = state;
    let over = false;
    const end = (err) => {
      if (over) return;
      over = true;
      // 网页自己关的不算断
      if (!gone) {
        reason = err ? why(err)[zh ? 0 : 1] : "";
        state("down", reason);
      }
      web.end();
      far.destroy();
    };
    far.on("error", end).on("close", () => end());
    socket.on("close", () => end());
    web.on("close", () => end());
    web.write(accepted(now));
    if (now.rest.length) far.write(now.rest);
    far.pipe(web, { end: false });
    web.pipe(far, { end: false });
  }

  function answer(req, res) {
    const where = decodeURIComponent(new URL(req.url, "http://x").pathname).slice(1) || "index.html";
    if ((where === "up" || where === "over") && req.method === "POST") {
      mark(where === "up" ? "up" : "down");
      return res.writeHead(204).end();
    }
    if (where === "trust" && req.method === "POST") {
      // 只信刚才给用户看的那一个
      if (new URL(req.url, "http://x").searchParams.get("is") !== shown?.fingerprint) return res.writeHead(409).end();
      save("servers.json", { ...load("servers.json", {}), [to.server]: shown.fingerprint });
      return res.writeHead(204).end();
    }
    res.setHeader("Cache-Control", "no-store");
    if (where === "reason") return res.setHeader("Content-Type", "text/plain; charset=utf-8").end(reason);
    if (where === "cert") return res.setHeader("Content-Type", "application/json").end(JSON.stringify(shown ?? null));
    const file = path.join(PAGE, where);
    const type = TYPES[path.extname(file)];
    if (!type || !file.startsWith(PAGE + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.setHeader("Content-Type", `${type}; charset=utf-8`);
    if (where !== "index.html") return fs.createReadStream(file).pipe(res);
    const { name, server, size, user, password } = to;
    const setup = JSON.stringify({ lang: zh ? "zh-CN" : "en", name, server, size, login: { user, password: password ?? "" } });
    const fill = { lang: zh ? "zh-CN" : "en", setup: setup.replaceAll("<", "\\u003c") };
    res.end(fs.readFileSync(file, "utf8").replace(/\{(lang|setup)\}/g, (_, one) => fill[one]));
  }

  const { web, close } = await webPage(answer, { socket: relay });
  const page = { web, close };
  return page;
}

/** 网页给的头一个包。 */
function first(web) {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const done = (err, value) => {
      web.off("data", more).off("close", short);
      web.pause();
      err ? reject(err) : resolve(value);
    };
    const short = () => done(new Error("closed"));
    const more = (chunk) => {
      try {
        got = Buffer.concat([got, Buffer.from(chunk)]);
        const asked = request(got);
        if (asked) done(undefined, asked);
        else if (got.length > FIRST) done(new Error("too long"));
      } catch (err) {
        done(err);
      }
    };
    web.on("data", more).on("close", short);
  });
}

serve(
  {
    async "connect.test"({ values, address, by }, { signal }) {
      const to = target(values, address);
      const { socket, protocol, nla } = await plain(to, signal, () => dial(to, undefined, signal));
      socket.destroy();
      // 登录会占用对方的桌面，测试时不登录
      const unsure = by.lang === "en" ? "sign-in not verified" : "未验证登录";
      return { message: ["RDP", nla && "NLA", protocol.replace("TLSv", "TLS "), unsure].filter(Boolean).join(" · ") };
    },
    async "connect.open"({ key, values, address, again, by }, { signal }) {
      const to = target(values, address);
      // 插件重起过的不先试：连不连得上网页自己会说、会重连
      if (!again) (await plain(to, signal, () => dial(to, undefined, signal))).socket.destroy();
      const page = await show(key, to, by.lang);
      open.get(key)?.close();
      open.set(key, page);
      return { web: page.web };
    },
  },
  {
    on: {
      "connect.close": ({ key }) => {
        open.get(key)?.close();
        open.delete(key);
      },
    },
  },
);
