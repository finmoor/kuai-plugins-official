// 远程桌面的头几步：X.224 协商、TLS 握手。登录（NLA）由网页里的 IronRDP 做，这里不碰密码。
// 网页和这里之间说 RDCleanPath：网页给第一个包，这里连上、握手，把服务器的回应和证书交回去，后面只转字节。
// 报文照 https://github.com/Devolutions/IronRDP/tree/master/crates/ironrdp-rdcleanpath
"use strict";

const crypto = require("node:crypto");
const net = require("node:net");
const tls = require("node:tls");

/** 等对方回话最多这么久 */
const WAIT = 10_000;
/** RDCleanPath 的版本 */
const VERSION = 3390;
/** 给网页的错误码：标准里的，和这个插件自己的（16384 起） */
const CODES = { general: 1, unreachable: 103, dns: 104, tls: 105, untrusted: 16385 };

const REASONS = {
  ECONNREFUSED: ["连接被拒绝", "Connection refused"],
  ENOTFOUND: ["无法解析主机名", "Could not resolve the host name"],
  EAI_AGAIN: ["无法解析主机名", "Could not resolve the host name"],
  EHOSTUNREACH: ["主机不可达", "Host unreachable"],
  ENETUNREACH: ["网络不可达", "Network unreachable"],
  ECONNRESET: ["连接被重置", "Connection reset"],
  EPIPE: ["连接已断开", "Connection closed"],
  ETIMEDOUT: ["连接超时", "Connection timed out"],
  ENOTRDP: ["该端口上不是远程桌面服务", "The port is not a Remote Desktop service"],
  ESHORT: ["服务器提前断开", "The server closed the connection"],
  ETLS: ["无法建立加密连接", "Could not establish an encrypted connection"],
  // 协商被拒绝（MS-RDPBCGR 2.2.1.2.2）
  REFUSED1: ["服务器要求 TLS", "The server requires TLS"],
  REFUSED2: ["服务器不允许 TLS", "The server does not allow TLS"],
  REFUSED3: ["服务器没有证书", "The server has no certificate"],
  REFUSED5: ["服务器要求网络级别身份验证", "The server requires Network Level Authentication"],
};

/** 出错的原因：`[中文, 英文]`。 */
function why(err) {
  return REASONS[err.code] ?? [err.message, err.message];
}

const coded = (code) => Object.assign(new Error(code), { code });

// ---------- DER ----------

function pack(tag, body) {
  const size = [];
  for (let left = body.length; left > 0; left = Math.floor(left / 256)) size.unshift(left % 256);
  const head = body.length < 128 ? [body.length] : [0x80 | size.length, ...size];
  return Buffer.concat([Buffer.from([tag, ...head]), body]);
}

function whole(number) {
  const bytes = [];
  for (let left = number; left > 0; left = Math.floor(left / 256)) bytes.unshift(left % 256);
  if (!bytes.length || bytes[0] & 0x80) bytes.unshift(0);
  return pack(0x02, Buffer.from(bytes));
}

const field = (number, body) => pack(0xa0 | number, body);
const text = (value) => pack(0x0c, Buffer.from(value, "utf8"));
const bytes = (value) => pack(0x04, value);

/** 从 `at` 起的一项：`{tag, body, end}`；还没收全是 undefined。长度写得离谱的报错。 */
function item(data, at = 0, most = 65536) {
  if (data.length < at + 2) return undefined;
  let size = data[at + 1];
  let start = at + 2;
  if (size & 0x80) {
    const count = size & 0x7f;
    if (count < 1 || count > 3) throw coded("EBADPDU");
    if (data.length < start + count) return undefined;
    size = data.readUIntBE(start, count);
    start += count;
  }
  if (size > most) throw coded("EBADPDU");
  const end = start + size;
  return data.length < end ? undefined : { tag: data[at], body: data.subarray(start, end), end };
}

/** 一串字段：编号 → 里面那一项。 */
function fields(body) {
  const all = new Map();
  for (let at = 0; at < body.length; ) {
    const one = item(body, at);
    const inside = one && (one.tag & 0xe0) === 0xa0 && item(one.body);
    if (!inside) throw coded("EBADPDU");
    all.set(one.tag & 0x1f, inside.body);
    at = one.end;
  }
  return all;
}

/** 网页给的头一个包：`{x224, rest}`；还没收全是 undefined。写在里面的地址不看：连哪台由主机定。 */
function request(data) {
  if (data.length && data[0] !== 0x30) throw coded("EBADPDU");
  const one = item(data);
  if (!one) return undefined;
  const all = fields(one.body);
  const version = all.get(0);
  const x224 = all.get(6);
  if (!version || version.readUIntBE(0, version.length) !== VERSION || !x224) throw coded("EBADPDU");
  return { x224, rest: data.subarray(one.end) };
}

/** 连上了，回给网页的。 */
function accepted({ x224, chain, address }) {
  return pack(0x30, Buffer.concat([
    field(0, whole(VERSION)),
    field(6, bytes(x224)),
    field(7, pack(0x30, Buffer.concat(chain.map(bytes)))),
    field(9, text(address)),
  ]));
}

/** 没连上，回给网页的。 */
function refused(code) {
  return pack(0x30, Buffer.concat([field(0, whole(VERSION)), field(1, pack(0x30, field(0, whole(code))))]));
}

/** 出错对应哪个错误码。 */
function codeOf(err) {
  if (err.code === "ENOTFOUND" || err.code === "EAI_AGAIN") return CODES.dns;
  if (err.code === "ETLS") return CODES.tls;
  return REASONS[err.code] ? CODES.unreachable : CODES.general;
}

// ---------- 连接 ----------

/** 自己试的时候说的第一句：TLS、NLA 都行。 */
const HELLO = Buffer.from([3, 0, 0, 19, 14, 0xe0, 0, 0, 0, 0, 0, 1, 0, 8, 0, 0x0b, 0, 0, 0]);

/** 连上 `host:port`，说 `hello`，等服务器回协商结果，再握手。
 *  回 `{socket, x224, chain, nla, protocol, fingerprint}`；socket 是加密的那条，停着没在读。 */
function dial({ host, port }, hello = HELLO, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, noDelay: true });
    let got = Buffer.alloc(0);
    let secure;
    const stop = () => done(coded("ABORT_ERR"));
    const done = (err, value) => {
      clearTimeout(late);
      signal?.removeEventListener("abort", stop);
      for (const one of [socket, secure]) one?.removeListener("error", done).removeListener("close", short).on("error", () => {});
      if (!err) return resolve(value);
      secure?.destroy();
      socket.destroy();
      reject(err);
    };
    const short = () => done(coded(secure ? "ETLS" : got.length ? "ENOTRDP" : "ESHORT"));
    const late = setTimeout(() => done(coded("ETIMEDOUT")), WAIT);
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop);
    socket.on("error", done).on("close", short);
    socket.on("connect", () => socket.write(hello));
    socket.on("data", function answer(chunk) {
      got = Buffer.concat([got, chunk]);
      if (got[0] !== 3) return done(coded("ENOTRDP"));
      if (got.length < 4) return;
      const size = got.readUInt16BE(2);
      if (size < 11 || size > 1024) return done(coded("ENOTRDP"));
      if (got.length < size) return;
      socket.removeListener("data", answer);
      const x224 = got.subarray(0, size);
      // 没有协商结果：只会很老的加密方式
      if (size < 19) return done(coded("REFUSED2"));
      const chosen = x224.readUInt32LE(15);
      if (x224[11] === 3) return done(coded(REASONS[`REFUSED${chosen}`] ? `REFUSED${chosen}` : "ENOTRDP"));
      if (x224[11] !== 2) return done(coded("ENOTRDP"));
      if (chosen === 0) return done(coded("REFUSED2"));
      socket.removeListener("error", done).removeListener("close", short).on("error", () => {});
      // 证书多是自己签的：不靠证书机构，记着指纹，由用户核对
      secure = tls.connect({ socket, rejectUnauthorized: false, minVersion: "TLSv1", ...(net.isIP(host) ? {} : { servername: host }) });
      secure.on("error", (err) => done(err.code === "ECONNRESET" ? coded("ESHORT") : coded("ETLS"))).on("close", short);
      secure.once("secureConnect", () => {
        const chain = [];
        for (let one = secure.getPeerCertificate(true); one?.raw && chain.length < 8; one = one.issuerCertificate) {
          if (chain.some((had) => had.equals(one.raw))) break;
          chain.push(one.raw);
        }
        if (!chain.length) return done(coded("ETLS"));
        done(undefined, {
          socket: secure,
          x224,
          chain,
          nla: (chosen & 0x0a) !== 0,
          protocol: secure.getProtocol(),
          fingerprint: fingerprint(chain[0]),
          address: `${socket.remoteAddress}:${socket.remotePort}`,
        });
      });
    });
  });
}

function fingerprint(raw) {
  return crypto.createHash("sha256").update(raw).digest("hex").toUpperCase().match(/../g).join(":");
}

module.exports = { CODES, accepted, codeOf, coded, dial, fields, item, pack, refused, request, why };
