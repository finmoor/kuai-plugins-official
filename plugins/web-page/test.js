// node --test plugins/web-page/test.js
"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const zlib = require("node:zlib");

const { stand } = require("../../sdk/stand.js");
const { webPage } = require("./kuai.js");
const { Cookies } = require("./cookies.js");
const { Proxy: Web } = require("./proxy.js");
const { css, hollow, html, js, lost, relative, up } = require("./rewrite.js");

const SITE = "https://a.example";

test("地址改成相对的：只改上游的、写死的", () => {
  assert.deepEqual(["/", "/x", "/a/b", "/a/b/?q=/1/2"].map(up), ["./", "./", "../", "../../"]);
  const fix = (address) => relative(address, "../", SITE);
  assert.deepEqual(["/x?y", `${SITE}/x`, "//a.example/x", SITE].map(fix), ["../x?y", "../x", "../x", "../"]);
  for (const same of ["x", "./x", "#a", "https://a.example.org/x", "//b.example/x", "data:,/x", "mailto:a@a.example"]) assert.equal(fix(same), same);
});

test("网页、样式、脚本", () => {
  const page = html(
    `<!doctype html><HTML><head lang="en"><title>x</title><link href=/a.css integrity="sha256-x"><meta http-equiv="Content-Security-Policy" content="default-src 'self'">
<style>a{background:url(/i.png)}</style><script type="module">import x from "/m.js";</script></head>
<body><a href='${SITE}/p'>p</a><img srcset="/1.png 1x, /2.png 2x"><form action="/go"></form><a href="//b.example/x">b</a></body></HTML>`,
    "/d/abc",
    SITE,
    [["seen", "1</script>"]],
  );
  for (const want of ["href=../a.css", "url(../i.png)", 'from "../m.js"', "href='../p'", 'srcset="../1.png 1x, ../2.png 2x"', 'action="../go"', 'href="//b.example/x"']) {
    assert.ok(page.includes(want), want);
  }
  assert.ok(!/integrity|security-policy/i.test(page));
  // 插进去的一段在最前面，不会提前收尾，只有 ASCII
  const script = /^<!doctype html><HTML><head lang="en"><script>([^]*?)<\/script><title>/.exec(page)[1];
  new vm.Script(script);
  assert.match(script, /^[\0-\x7f]*$/);
  // <base>：自己照这一页算，别的从它算
  const based = html('<base href="/app/x/"><img src="/i.png">', "/d", SITE);
  assert.ok(based.includes('<base href="./app/x/"><img src="../../i.png">'), based);
  assert.equal(css(`@import "/b.css";a{b:url( '/i.png' ) url(i.png)}`, "../", SITE), `@import "../b.css";a{b:url( '../i.png' ) url(i.png)}`);
  assert.equal(js(`import"/a.js";import("/b.js");export * from '/c.js';x="/d"`, "./"), `import"./a.js";import("./b.js");export * from './c.js';x="/d"`);
});

/** 插进网页的那段跑起来：只有它用得到的几样，`<script>` 的 `src` 设成什么记在节点上。 */
function patched(path, text = "") {
  const start = `http://127.0.0.1:9/key/o${path}`;
  const heard = {};
  const kept = {};
  const location = new URL(start);
  const move = function (_state, _title, address) {
    if (address != null) location.href = new URL(address, window.document.baseURI).href;
  };
  const document = {
    base: null,
    get baseURI() {
      return this.base?.href ?? location.href;
    },
    createElement: () => ({ made: "", set href(to) { this.made = new URL(to, start).href; }, get href() { return this.made; } }),
    currentScript: { before: (tag) => (document.base = tag) },
  };
  class Element {
    all = {};
    setAttribute(name, value) {
      this.all[name] = String(value);
    }
  }
  const kind = (name) => {
    const Kind = class extends Element {};
    Object.defineProperty(Kind.prototype, name, {
      configurable: true,
      get() {
        return this.all[name];
      },
      set(value) {
        this.all[name] = String(value);
      },
    });
    return Kind;
  };
  class XMLHttpRequest {
    open() {}
  }
  const window = {
    ...{ URL, Map, Request, XMLHttpRequest, fetch: async () => {}, localStorage: {}, sessionStorage: { setItem: (name, value) => (kept[name] = value) }, document, location },
    ...{ history: { state: null, pushState: move, replaceState: move }, MutationObserver: class { observe() {} }, setTimeout: (work) => work() },
    ...{ addEventListener: (name, work) => (heard[name] = work), navigation: { addEventListener: (name, work) => (heard[name] = work) }, heard, kept },
    ...{ HTMLScriptElement: kind("src"), HTMLLinkElement: kind("href"), HTMLImageElement: kind("src"), HTMLIFrameElement: kind("src") },
  };
  window.window = window;
  vm.runInNewContext(/<script>([^]*?)<\/script>/.exec(html(text, path, SITE))[1], window);
  return window;
}

test("脚本现插的脚本、样式：一设上地址就改好，不等插进网页", () => {
  const { HTMLScriptElement, HTMLLinkElement, HTMLImageElement } = patched("/admin/x");
  const moved = "http://127.0.0.1:9/key/o/static/a.js?v=1";
  const script = new HTMLScriptElement();
  script.src = "/static/a.js?v=1";
  assert.equal(script.src, moved);
  script.setAttribute("SRC", `${SITE}/static/a.js?v=1`);
  assert.equal(script.all.SRC, moved);
  script.setAttribute("data-id", "/static/a.js");
  assert.equal(script.all["data-id"], "/static/a.js");
  const link = new HTMLLinkElement();
  link.href = "/a.css";
  assert.equal(link.href, "http://127.0.0.1:9/key/o/a.css");
  // 别的网站的、相对的、改过的不动
  const image = new HTMLImageElement();
  for (const same of ["https://b.example/i.png", "i.png", "data:,x", moved]) {
    image.src = same;
    assert.equal(image.src, same);
  }
});

test("单页应用：看到的是自己的路径，取东西、整页跳转还走原来那一段", () => {
  const shell = '<!doctype html><html><head><script src="/a.js"></script></head><body><div id="root">Loading...</div><noscript>Enable it</noscript></body></html>';
  assert.ok(hollow(shell));
  for (const not of ["<body><p>x</p></body>", '<script></script><body><a href="/x">x</a></body>', `<script></script><body>${"字".repeat(20)}${"x".repeat(41)}</body>`, "<script></script>"]) assert.ok(!hollow(not), not);

  const window = patched("/signin?a=1", shell);
  const { document, heard, history, location, HTMLScriptElement } = window;
  const path = () => location.href.slice("http://127.0.0.1:9".length);
  assert.equal(path(), "/signin?a=1");
  assert.equal(document.baseURI, "http://127.0.0.1:9/key/o/signin?a=1");
  const load = (address) => Object.assign(new HTMLScriptElement(), { src: address }).src;
  assert.equal(load("/static/a.js"), "http://127.0.0.1:9/key/o/static/a.js");
  // 换页：路径、完整的网址、相对的
  history.pushState(null, "", "/admin/x");
  assert.deepEqual([path(), document.baseURI], ["/admin/x", "http://127.0.0.1:9/key/o/admin/x"]);
  history.pushState(null, "", `${SITE}/admin/y?b=2`);
  assert.equal(path(), "/admin/y?b=2");
  history.replaceState(null, "", "?c=3");
  assert.equal(path(), "/admin/y?c=3");
  history.replaceState(null, "");
  assert.equal(path(), "/admin/y?c=3");
  // 页内的只动 #，去别的页的放行
  const go = (url, more = {}) => {
    let stopped = false;
    heard.navigate({ destination: { url }, cancelable: true, preventDefault: () => (stopped = true), ...more });
    return stopped;
  };
  for (const other of ["http://127.0.0.1:9/key/o/other#part", "http://127.0.0.1:9/admin/y?c=3", "https://b.example/#part"]) assert.ok(!go(other), other);
  assert.ok(go("http://127.0.0.1:9/key/o/admin/y?c=3#part"));
  assert.equal(path(), "/admin/y?c=3#part");

  // 刷新、后退去的是换过的地址：从记着的那一段回来；没记着、已经带着的不动
  const back = (href, saved) => {
    const went = [];
    const { pathname, search, hash } = new URL(href);
    const say = (zh) => zh;
    vm.runInNewContext(/<script>([^]*?)<\/script>/.exec(lost(say))[1], { sessionStorage: { getItem: (name) => saved[name] ?? null }, location: { pathname, search, hash, replace: (to) => went.push(to) } });
    return went;
  };
  assert.ok(Object.keys(window.kept).length === 1 && Object.values(window.kept)[0] === "/key/o/");
  assert.deepEqual(back(location.href, window.kept), ["/key/o/admin/y?c=3#part"]);
  assert.deepEqual(back(location.href, {}), []);
  assert.deepEqual(back("http://127.0.0.1:9/key/o/admin/y", window.kept), []);

  // 有内容的网页不动
  const plain = patched("/d/x", '<script></script><body><a href="/x">x</a></body>');
  assert.equal(plain.location.pathname, "/key/o/d/x");
  assert.equal(plain.heard.navigate, undefined);
});

test("Cookie：照路径给，过期的不给，脚本看不到、改不了只给服务器看的", () => {
  const jar = new Cookies();
  const secure = true;
  jar.take("sid=1; Path=/; HttpOnly; Secure", "/login", { secure });
  jar.take("sid=2; Path=/", "/x", { secure, script: true });
  jar.take("theme=dark; Max-Age=60", "/app/x", { secure, script: true }, 1000);
  jar.take("old=1; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT", "/", { secure });
  jar.take("no=1; Secure", "/", { secure: false });
  jar.take("坏的", "/", { secure });
  assert.deepEqual(jar.for("/app/y", {}, 2000).map((one) => one.name), ["theme", "sid"]);
  assert.deepEqual(jar.for("/apple", {}, 2000).map((one) => one.value), ["1"]);
  assert.deepEqual(jar.for("/app/y", { script: true }, 2000).map((one) => one.name), ["theme"]);
  assert.equal(jar.for("/app/y", {}, 62000).length, 1);
  jar.take("sid=; Path=/; Max-Age=0", "/", { secure });
  assert.equal(jar.header("/"), "");
});

/** 一个上游，和经插件打开它的那一头。 */
async function open(handler, more = {}) {
  const seen = [];
  const site = http.createServer((req, res) => {
    seen.push(req);
    handler(req, res);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const proxy = new Web({ address: `${origin}${more.path ?? "/"}`, cookies: new Cookies(), ...more });
  const page = await webPage((req, res) => proxy.serve(req, res), { socket: (...args) => proxy.socket(...args) });
  const get = (path, { headers = {}, method = "GET", body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: page.web.port, path: `${page.web.path}${path}`, method, headers }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", reject).end(body);
    });
  return { get, page, origin, seen, proxy, site, close: () => (page.close(), site.close(), site.closeAllConnections()) };
}

test("经它打开：先到填的那一页，头和 Cookie 换好，压缩的也改得了", async () => {
  const one = await open(
    (req, res) => {
      if (req.url === "/login") return res.writeHead(302, { Location: "/d/abc", "Set-Cookie": "sid=1; Path=/; HttpOnly" }).end();
      const headers = { "Content-Type": "text/html; charset=gbk", "Content-Encoding": "gzip", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'self'" };
      // 不是 UTF-8 的字节原样过
      res.writeHead(200, headers).end(zlib.gzipSync(Buffer.concat([Buffer.from('<img src="/a.png">'), Buffer.from([0xc4, 0xe3])])));
    },
    { path: "/login?a=1#b", authorization: "Bearer x" },
  );
  assert.equal((await one.get("")).headers.location, "o/login?a=1#b");
  const login = await one.get("o/login", { headers: { Origin: "null", Referer: "http://127.0.0.1/秘密".normalize().replace(/[^\0-\x7f]/g, "x"), Cookie: "mine=1", "Sec-Fetch-Mode": "navigate" } });
  assert.deepEqual([login.status, login.headers.location, login.headers["set-cookie"]], [302, "./d/abc", undefined]);
  const [first] = one.seen;
  assert.equal(first.headers.host, one.origin.slice(7));
  assert.equal(first.headers.origin, one.origin);
  assert.equal(first.headers.authorization, "Bearer x");
  for (const name of ["referer", "cookie", "sec-fetch-mode"]) assert.equal(first.headers[name], undefined, name);

  const page = await one.get("o/d/abc");
  assert.equal(one.seen[1].headers.cookie, "sid=1");
  assert.ok(page.text.includes('<img src="../a.png">'));
  for (const name of ["x-frame-options", "content-security-policy", "content-encoding"]) assert.equal(page.headers[name], undefined, name);
  // 脚本写的 Cookie
  assert.equal((await one.get("cookie", { method: "POST", body: "theme=dark; path=/" })).status, 204);
  const again = await one.get("o/d/abc");
  assert.ok(again.text.includes('[["theme","dark"]]'));
  assert.equal(one.seen[2].headers.cookie, "sid=1; theme=dark");
  one.close();
});

test("只去填的那个网站：绕路的、跳出去的都不去", async () => {
  const other = http.createServer((_, res) => res.end("别处")).listen(0, "127.0.0.1");
  await new Promise((resolve) => other.on("listening", resolve));
  const away = `127.0.0.1:${other.address().port}`;
  const one = await open((req, res) => {
    if (req.url === "/away") return res.writeHead(302, { Location: `http://${away}/x?<b>` }).end();
    res.end(`到了 ${req.url}`);
  });
  for (const path of [`o//${away}/x`, `o/http://${away}/x`, `o/\\\\${away}/x`, `o/@${away}/x`]) {
    assert.match((await one.get(path)).text, /^到了 \//, path);
  }
  for (const path of [`http://${away}/`, "x", "o", "cookie"]) assert.equal((await one.get(path)).status, 404, path);
  const left = await one.get("o/away");
  assert.equal(left.status, 200);
  assert.ok(left.text.includes("已跳转到其他网站") && !left.text.includes("别处") && !left.text.includes("<b>/"));
  // 不带随机的那段
  const bare = await new Promise((resolve) => http.get({ host: "127.0.0.1", port: one.page.web.port, path: "/o/" }, (res) => resolve(res.resume().statusCode)));
  assert.equal(bare, 403);
  // 上游没了
  one.site.close();
  one.site.closeAllConnections();
  const down = await one.get("o/");
  assert.equal(down.status, 502);
  assert.match(down.text, /ECONNREFUSED/);
  one.close();
  other.close();
});

test("WebSocket 接到上游，两头都通", async () => {
  const one = await open(() => {});
  one.site.on("upgrade", (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${req.headers["sec-websocket-key"]}\r\n\r\n${req.url}`);
    socket.pipe(socket);
  });
  const socket = net.connect(one.page.web.port, "127.0.0.1");
  let got = "";
  socket.on("data", (some) => (got += some));
  const until = async (want) => {
    while (!got.includes(want)) await new Promise((resolve) => socket.once("data", resolve));
  };
  socket.write(`GET ${one.page.web.path}o/live HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: k1\r\n\r\n`);
  await until("/live");
  assert.match(got, /^HTTP\/1\.1 101 [^]*sec-websocket-accept: k1/i);
  socket.write("你好");
  await until("你好");
  // 关了页面，两头都断
  const ended = new Promise((resolve) => socket.on("close", resolve).on("error", () => {}));
  one.close();
  await ended;
});

test("整个起来：没填网址的说一声，填了的给网页，关了端口也关", async (t) => {
  const site = http.createServer((req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<p>${req.headers.authorization}</p>`));
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => (site.closeAllConnections(), site.close()));
  const by = { lang: "zh-CN" };
  const start = async (settings) => {
    const one = stand([path.join(__dirname, "main.js")], { answers: { "host.keep.get": () => ({ value: null }) } });
    await one.hello(settings);
    return { one, open: () => one.call("view.open", { key: "1", page: "page", by }) };
  };
  const empty = await start({});
  assert.equal((await empty.open()).error.message, "请在插件的设置中填写网址");
  await empty.one.end();
  const bad = await start({ url: "file:///etc/passwd" });
  assert.match((await bad.open()).error.message, /网址无效/);
  await bad.one.end();

  const { one, open } = await start({ url: `127.0.0.1:${site.address().port}`, authorization: "Bearer x" });
  const { web } = (await open()).result;
  const get = async (where) => fetch(`http://127.0.0.1:${web.port}${where}`);
  assert.ok((await (await get(web.path)).text()).endsWith("<p>Bearer x</p>"));
  // 不带那一段的不答应，也不说出来
  const out = await get("/signin");
  const said = await out.text();
  assert.equal(out.status, 403);
  assert.ok(said.includes("无此页面") && !said.includes(web.path.slice(1, -1)));
  one.send({ method: "view.close", params: { key: "1" } });
  for (let n = 0; ; n++) {
    if (!(await get(web.path).catch(() => null))) break;
    assert.ok(n < 100, "端口没关");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await one.end();
});
