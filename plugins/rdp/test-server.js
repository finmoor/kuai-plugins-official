// 测试用的服务器：答协商、做 TLS 握手，之后收到什么原样送回去。不会真的登录。
"use strict";

const crypto = require("node:crypto");
const net = require("node:net");
const tls = require("node:tls");

const { pack } = require("./rdp.js");

const all = (...parts) => Buffer.concat(parts);
const oid = (hex) => pack(0x06, Buffer.from(hex, "hex"));

/** 现做一张自己签的证书：`{key, cert}`。 */
function certificate(name) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const how = pack(0x30, oid("2a8648ce3d040302"));
  const who = pack(0x30, pack(0x31, pack(0x30, all(oid("550403"), pack(0x0c, Buffer.from(name))))));
  const dates = pack(0x30, all(pack(0x17, Buffer.from("200101000000Z")), pack(0x17, Buffer.from("491231235959Z"))));
  const number = pack(0x02, Buffer.from([1, ...crypto.randomBytes(8)]));
  const body = pack(0x30, all(number, how, who, dates, who, publicKey.export({ type: "spki", format: "der" })));
  const sign = crypto.sign("sha256", body, privateKey);
  const der = pack(0x30, all(body, how, pack(0x03, all(Buffer.from([0]), sign))));
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }), cert: pem, der };
}

/** 协商的回应：`kind` 2 是选定了哪种，3 是拒绝的原因。 */
const answer = (kind, value) => Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0x12, 0x34, 0, kind, 0, 8, 0, value, 0, 0, 0]);

/** `how`：`says` 协商时回的（不写是选 NLA）；`name` 证书上的名字；`port` 要哪个端口。 */
async function serve({ says = answer(2, 2), name = "test", port = 0 } = {}) {
  const pair = certificate(name);
  const secureContext = tls.createSecureContext(pair);
  const sockets = new Set();
  const asked = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => {});
    socket.once("data", (hello) => {
      asked.push(hello);
      socket.write(says);
      if (says[11] !== 2) return socket.end();
      const secure = new tls.TLSSocket(socket, { isServer: true, secureContext });
      secure.on("error", () => {});
      secure.pipe(secure);
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const cut = () => sockets.forEach((socket) => socket.destroy());
  return {
    port: server.address().port,
    der: pair.der,
    asked,
    cut,
    close: () => (server.close(), cut()),
  };
}

module.exports = { answer, serve };
