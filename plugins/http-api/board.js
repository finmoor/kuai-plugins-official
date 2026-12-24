// 各会话在做什么。只管运行着 AI 程序的。
"use strict";

/** 没有对话、也没有钩子的程序，状态照屏幕猜：这么久没有新的输出就算停了 */
const QUIET = 11_000;

class Board {
  /** `changed(会话)`：有一个变了，结束的 `state` 是 `closed`。 */
  constructor(changed) {
    this.all = new Map();
    this.changed = changed;
  }

  put(one) {
    const was = this.all.get(one.id);
    // 状态没变的，从什么时候起照原来的
    if (was?.state === one.state) one.since = was.since;
    this.all.set(one.id, one);
    if (!was || ["state", "name", "program"].some((key) => was[key] !== one[key])) this.changed(one);
  }

  remove(id) {
    const was = this.all.get(id);
    if (!was) return;
    this.all.delete(id);
    this.changed({ ...was, state: "closed", since: Date.now() });
  }

  /** 这台主机的：kuaid 推来的一批。 */
  push(events) {
    for (const { kind, at, host, session, state } of events) {
      if (kind !== "session") continue;
      const { id, name, program, cwd } = session;
      if (state === "closed" || !program) this.remove(id);
      else this.put({ id, host, name, program, cwd, state, since: at });
    }
  }

  /** 另一台主机现在的全部：`kuai session list --json` 的 `items`。`still`：好一阵没有新的输出了。 */
  replace(host, items, still = false, now = Date.now()) {
    const kept = new Set();
    for (const { term, label, program, state, talk, hook, work_ms: ago, cwd } of items) {
      if (!program || state === "closed") continue;
      const guessed = state === "running" && !talk && !hook;
      const id = `${host}:${term}`;
      kept.add(id);
      const since = state === "running" ? now : now - (ago ?? 0);
      this.put({ id, host, name: label, program, cwd, state: guessed && still ? "idle" : state, since });
    }
    for (const id of this.all.keys()) if (id.startsWith(`${host}:`) && !kept.has(id)) this.remove(id);
  }

  /** 合在一起是什么状态：有等的算等，有在做的算在做。 */
  summary() {
    const count = { waiting: 0, running: 0, idle: 0, asleep: 0 };
    for (const { state } of this.all.values()) count[state] += 1;
    return { state: count.waiting ? "waiting" : count.running ? "running" : "idle", ...count };
  }

  /** 编号对得上的，没有就看名字；一个都没有、几个同名的回空的。 */
  find(which) {
    if (this.all.has(which)) return this.all.get(which);
    const same = [...this.all.values()].filter(({ name }) => name === which);
    return same.length === 1 ? same[0] : null;
  }
}

/** 给外面看的：时刻写成 RFC 3339，另带过了几秒（没有时钟的设备用）。 */
const shown = ({ since, ...one }, now = Date.now()) => ({ ...one, since: new Date(since).toISOString(), seconds: Math.max(0, Math.round((now - since) / 1000)) });

module.exports = { Board, QUIET, shown };
