// 状态变了请求用户填的网址：灯、Home Assistant 这样的不用写代码。只送最新的状态，没送成的隔一阵再试。
"use strict";

const { codes, fail, fetch, log } = require("./kuai.js");

/** 一次等多久 */
const WAIT = 10_000;
/** 没送成的隔多久再试；试完了照最后一个 */
const AGAIN = [5_000, 15_000, 60_000, 300_000];

/** 填的几行 → 网址。 */
const links = (text) =>
  (text ?? "").split(/\s+/).filter(Boolean).map((line) => {
    let url = null;
    try {
      url = new URL(line);
    } catch {}
    if (url && /^https?:$/.test(url.protocol)) return line;
    throw fail(`网址无效：${line}。应以 http:// 或 https:// 开头`, { code: codes.BAD_PARAMS, en: `Invalid URL: ${line}. It should start with http:// or https://` });
  });

/** 日志里只写到主机：别处常带着口令。 */
const where = (url) => new URL(url).origin;

/** 登录从网址里拆出来，换成请求头：`fetch` 不收带登录的网址。 */
function split(line) {
  const url = new URL(line);
  const read = (text) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  const login = `${read(url.username)}:${read(url.password)}`;
  if (login === ":") return { url: line, headers: {} };
  url.username = url.password = "";
  return { url: url.href, headers: { Authorization: `Basic ${Buffer.from(login).toString("base64")}` } };
}

class Hooks {
  /** `to`：状态 → 要请求的网址。 */
  constructor(to, method, again = AGAIN) {
    Object.assign(this, { to, method, again, state: "", stop: null });
  }

  /** 现在是 `state`：和上次一样的不再请求；上次还没送成的不送了。 */
  set(state, body) {
    if (state === this.state) return;
    this.state = state;
    this.stop?.abort();
    this.stop = new AbortController();
    for (const url of this.to[state]) void this.deliver(url, JSON.stringify(body), this.stop.signal);
  }

  async deliver(url, body, stop) {
    for (let times = 0; ; times += 1) {
      const err = await this.send(url, body, stop);
      if (stop.aborted) return;
      if (!err) {
        if (times > 0) log(`${where(url)}: ok`);
        return;
      }
      if (times === 0) log(`${where(url)}: ${err}`);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, this.again[Math.min(times, this.again.length - 1)]);
        stop.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });
      if (stop.aborted) return;
    }
  }

  /** 送一次：成了回空的，没成回为什么。 */
  async send(line, body, stop) {
    const { url, headers } = split(line);
    const one = new AbortController();
    const end = () => one.abort();
    const timer = setTimeout(end, WAIT);
    stop.addEventListener("abort", end, { once: true });
    try {
      const init = this.method === "GET" ? { headers } : { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body };
      const reply = await fetch(url, { ...init, signal: one.signal });
      await reply.body?.cancel();
      return reply.ok ? "" : `HTTP ${reply.status}`;
    } catch (err) {
      return (err.cause?.message || err.message).replaceAll(url, where(url));
    } finally {
      clearTimeout(timer);
      stop.removeEventListener("abort", end);
    }
  }
}

module.exports = { Hooks, links };
