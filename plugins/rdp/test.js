// node --test plugins/rdp/test.js
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { stand } = require("../../sdk/stand.js");
const rdp = require("./rdp.js");
const { answer, serve } = require("./test-server.js");

const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(check(), String(check));
};
const print = (der) => crypto.createHash("sha256").update(der).digest("hex").toUpperCase().match(/../g).join(":");
const hex = (text) => Buffer.from(text.replace(/\s/g, ""), "hex");

/** 网页给的头一个包，和 IronRDP 编出来的一样：版本、地址、令牌、X.224。 */
const X224 = hex("0300 0013 0ee0 0000 0000 0001 0008 000b 0000 00");
const field = (number, tag, body) => rdp.pack(0xa0 | number, rdp.pack(tag, body));
const hello = (version = 3390) =>
  rdp.pack(0x30, Buffer.concat([
    field(0, 0x02, Buffer.from([version >> 8, version & 255])),
    field(2, 0x0c, Buffer.from("elsewhere:3389")),
    field(3, 0x0c, Buffer.from("-")),
    field(6, 0x04, X224),
  ]));

test("报文：长短、没收全、多收了、认不出的", () => {
  // 129 字节起长度要另写
  for (const size of [0, 127, 128, 255, 256, 5000]) {
    const one = rdp.item(rdp.pack(0x04, Buffer.alloc(size, 7)));
    assert.deepEqual([one.tag, one.body.length], [0x04, size]);
  }
  const first = hello();
  for (let cut = 0; cut < first.length; cut += 1) assert.equal(rdp.request(first.subarray(0, cut)), undefined, String(cut));
  const got = rdp.request(Buffer.concat([first, Buffer.from("more")]));
  assert.deepEqual([got.x224, got.rest.toString()], [X224, "more"]);
  for (const bad of [hello(1), Buffer.from("GET / HTTP/1.1\r\n"), hex("30 84 ffffffff"), hex("30 03 020101"), hex("30 83 ffffff")]) {
    assert.throws(() => rdp.request(bad), { code: "EBADPDU" }, bad.toString("hex"));
  }
});

test("报文：回给网页的一个字节不差", () => {
  // 3390 = 0x0d3e；错误码 103、16385
  assert.equal(rdp.refused(103).toString("hex"), "300fa00402020d3ea1073005a003020167");
  assert.equal(rdp.refused(rdp.CODES.untrusted).toString("hex"), "3010a00402020d3ea1083006a00402024001");
  const said = rdp.accepted({ x224: hex("aabb"), chain: [hex("01"), hex("02")], address: "h:1" });
  assert.equal(said.toString("hex"), "301da00402020d3ea6040402aabba7083006040101040102a9050c03683a31");
});

test("握手：选定、拒绝、不是远程桌面的、没人听的", async () => {
  const said = (to) => rdp.dial({ host: "127.0.0.1", ...to }).then(assert.fail, (err) => rdp.why(err)[0]);
  for (const [chosen, nla] of [[1, false], [2, true], [8, true]]) {
    const server = await serve({ says: answer(2, chosen) });
    const got = await rdp.dial({ host: "127.0.0.1", port: server.port }, X224);
    assert.deepEqual([got.nla, got.fingerprint, got.chain.length], [nla, print(server.der), 1]);
    assert.deepEqual(server.asked, [X224]);
    got.socket.destroy();
    server.close();
  }
  for (const [says, why] of [
    [answer(3, 5), "服务器要求网络级别身份验证"],
    [answer(3, 2), "服务器不允许 TLS"],
    [answer(2, 0), "服务器不允许 TLS"],
    [hex("0300 000b 06d0 0000 1234 00"), "服务器不允许 TLS"],
    [Buffer.from("SSH-2.0-x\r\n"), "该端口上不是远程桌面服务"],
  ]) {
    const server = await serve({ says });
    assert.equal(await said({ port: server.port }), why);
    server.close();
  }
  const shy = net.createServer((socket) => socket.end().resume());
  await new Promise((resolve) => shy.listen(0, "127.0.0.1", resolve));
  const { port } = shy.address();
  assert.equal(await said({ port }), "服务器提前断开");
  await new Promise((resolve) => shy.close(resolve));
  assert.equal(await said({ port }), "连接被拒绝");
  await assert.rejects(rdp.dial({ host: "127.0.0.1", port }, X224, AbortSignal.abort()), { code: "ABORT_ERR" });
});

test("键盘：每个键一个码，和标准的对得上", async () => {
  const { CODES } = await import(pathToFileURL(path.join(__dirname, "page/keys.js")).href);
  assert.equal(new Set(CODES.values()).size, CODES.size);
  const some = { Escape: 0x01, Tab: 0x0f, KeyP: 0x19, Enter: 0x1c, KeyL: 0x26, Backslash: 0x2b, KeyM: 0x32, Space: 0x39, F10: 0x44, ScrollLock: 0x46,
    Numpad0: 0x52, NumpadDecimal: 0x53, F12: 0x58, Delete: 0xe053, AltRight: 0xe038 };
  for (const [name, code] of Object.entries(some)) assert.equal(CODES.get(name), code, name);
});

test("打开：网页的文件拿得到，别的拿不到；证书要信任过才接着连，断了说得出为什么", async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "kuai-rdp-"));
  const one = stand([path.join(__dirname, "main.js")], { env: { KUAI_PLUGIN_DATA: data } });
  t.after(async () => {
    await one.end();
    fs.rmSync(data, { recursive: true, force: true });
  });
  const { call, send, next } = one;
  const state = async () => (await next(({ method }) => method === "connect.state")).params;
  await one.hello();
  const server = await serve();
  t.after(() => server.close());
  const values = { host: "127.0.0.1", port: server.port, user: "AREA\\user", password: "</script>", size: "resize" };
  const address = `AREA\\user@127.0.0.1:${server.port}`;
  const tested = await call("connect.test", { connect: "rdp", values, address, by: { lang: "zh-CN" } });
  assert.deepEqual(tested.result, { message: "RDP · NLA · TLS 1.3 · 未验证登录" });
  const ask = { key: "c1", connect: "rdp", values, address, view: "web", by: { lang: "zh-CN" } };
  const { web } = (await call("connect.open", ask)).result;
  const base = `http://127.0.0.1:${web.port}${web.path}`;

  const page = await (await fetch(base)).text();
  assert.match(page, /<html lang="zh-CN">/);
  // 填的里面有什么都关在那段 JSON 里
  const setup = JSON.parse(/<script type="application\/json" id="setup">(.*?)<\/script>/s.exec(page)[1]);
  assert.deepEqual(setup, {
    lang: "zh-CN", name: address, server: `127.0.0.1:${server.port}`, size: "resize", login: { user: "AREA\\user", password: "</script>" },
  });
  // 引到的每个文件都在，要的名字都有
  const code = await (await fetch(`${base}page.js`)).text();
  for (const [, names, from] of code.matchAll(/^import \{ ([^}]+) \} from "\.\/([^"]+)";$/gm)) {
    const got = await fetch(base + from);
    assert.equal(got.status, 200, from);
    assert.match(got.headers.get("content-type"), /^text\/javascript/);
    const body = await got.text();
    const given = /export\s*\{([^}]*)\}\s*;?\s*$/.exec(body)?.[1] ?? body;
    for (const name of names.split(", ")) assert.match(given, new RegExp(`\\b${name}\\b`), `${from} ${name}`);
  }
  for (const wrong of ["main.js", "..%2fmain.js", "..%5cmain.js", "iron/README.md", "none.js"]) {
    assert.equal((await fetch(base + wrong)).status, 404, wrong);
  }

  if (!globalThis.WebSocket) return;
  const connect = () => {
    const ws = new WebSocket(`${base.replace("http", "ws")}ws`);
    ws.binaryType = "arraybuffer";
    ws.got = Buffer.alloc(0);
    ws.onopen = () => ws.send(hello());
    ws.onmessage = ({ data }) => (ws.got = Buffer.concat([ws.got, Buffer.from(data)]));
    return ws;
  };
  const shut = (ws) => until(() => ws.readyState === WebSocket.CLOSED);
  const cert = async () => (await fetch(`${base}cert`)).json();
  const trust = async (is) => (await fetch(`${base}trust?is=${encodeURIComponent(is)}`, { method: "POST" })).status;

  // 没见过的证书：不往下走；只能信任刚才给出来的那一个
  assert.equal(await trust(print(server.der)), 409);
  let ws = connect();
  await shut(ws);
  assert.deepEqual(ws.got, rdp.refused(rdp.CODES.untrusted));
  assert.deepEqual(await cert(), { fingerprint: print(server.der), known: false, changed: false });
  assert.equal(await trust("00"), 409);
  assert.equal(await trust(print(server.der)), 204);

  // 信任了：交回服务器的回应和证书，后面的字节两头原样转
  ws = connect();
  await until(() => rdp.item(ws.got));
  const said = rdp.fields(rdp.item(ws.got).body);
  assert.deepEqual([...said.keys()], [0, 6, 7, 9]);
  assert.deepEqual(said.get(6), answer(2, 2));
  assert.deepEqual(rdp.item(said.get(7)).body, server.der);
  assert.deepEqual(server.asked.at(-1), X224);
  const lead = ws.got.length;
  const big = crypto.randomBytes(300_000);
  ws.send(big);
  await until(() => ws.got.length === lead + big.length);
  assert.ok(ws.got.subarray(lead).equals(big));
  // 网页说登录好了才算连上
  assert.deepEqual(one.left("connect.state"), []);
  await fetch(`${base}up`, { method: "POST" });
  assert.deepEqual(await state(), { key: "c1", state: "up", text: "" });
  server.cut();
  await shut(ws);
  assert.equal((await state()).state, "down");
  // 远程那边好好地结束了：网页自己关的，也算断开
  ws = connect();
  await until(() => rdp.item(ws.got));
  await fetch(`${base}up`, { method: "POST" });
  assert.equal((await state()).state, "up");
  ws.close();
  await shut(ws);
  await fetch(`${base}over`, { method: "POST" });
  assert.deepEqual(await state(), { key: "c1", state: "down", text: "" });

  // 同一个地址换了证书
  server.close();
  const other = await serve({ port: server.port });
  t.after(() => other.close());
  ws = connect();
  await shut(ws);
  assert.deepEqual(await cert(), { fingerprint: print(other.der), known: false, changed: true });
  // 记着证书的文件读不了：说出原因，不当成没见过的
  const kept = path.join(data, "servers.json");
  const text = fs.readFileSync(kept);
  fs.rmSync(kept);
  fs.mkdirSync(kept);
  ws = connect();
  await shut(ws);
  assert.deepEqual(ws.got, rdp.refused(rdp.CODES.general));
  assert.notEqual(await (await fetch(`${base}reason`)).text(), "");
  assert.equal(await trust(print(other.der)), 500);
  fs.rmdirSync(kept);
  fs.writeFileSync(kept, text);
  // 头一个包不对的
  ws = new WebSocket(`${base.replace("http", "ws")}ws`);
  ws.onopen = () => ws.send("GET / HTTP/1.1");
  await shut(ws);

  other.close();
  one.left("connect.state");
  ws = connect();
  await shut(ws);
  assert.deepEqual(ws.got, rdp.refused(rdp.CODES.unreachable));
  assert.equal(await (await fetch(`${base}reason`)).text(), "连接被拒绝");

  // 没填端口的，地址里不写；证书按补全了的记
  for (const [short, whole] of [["user@10.0.0.5", "10.0.0.5:3389"], ["a@b.c@host", "host:3389"], ["fe80::1", "[fe80::1]:3389"], ["[fe80::1]:3390", "[fe80::1]:3390"]]) {
    const { web } = (await call("connect.open", { ...ask, key: "c3", address: short, again: true })).result;
    const page = await (await fetch(`http://127.0.0.1:${web.port}${web.path}`)).text();
    assert.equal(JSON.parse(/id="setup">(.*?)<\/script>/s.exec(page)[1]).server, whole, short);
  }

  send({ method: "connect.close", params: { key: "c1" } });
  let gone = false;
  await until(() => (fetch(base).catch(() => (gone = true)), gone));
  const refused = await call("connect.open", { ...ask, key: "c2" });
  assert.equal(refused.error.message, `无法连接 ${address}：连接被拒绝`);
  // 插件重起过的照样给网页，由它自己重连
  assert.ok((await call("connect.open", { ...ask, key: "c2", again: true })).result.web.port);
});
