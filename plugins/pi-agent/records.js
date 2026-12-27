// 读 pi 存的会话记录（一行一条 JSON），出对话的条目。
//
// 记录的写法（1.2.0 上核对过）：
//
// - 第一行是会话的头；之后每条有 `id`、`parentId`，连成一棵树：在程序里回到前面另起一支（/tree）时，新的
//   一条接在前面那条下面。现在这一支 = 从最后一行往上走到头。
// - `message` 的 `role`：`user`、`assistant`（`content` 里是 `thinking`、`text`、`toolCall`）、`toolResult`
//   （用 `toolCallId` 对上调用）、`bashExecution`（人用 `!` 运行的命令）、`system`（不显示）。`assistant` 的
//   `stopReason` 是 `toolUse` 时这一轮还没完；是 `error`、`errorMessage` 写着被中止的，是在命令运行时按了停止。
// - 出了错要自己再试、上下文满了要压缩了再来的：跟着写一条 `context_edit`（`targetId` 是那条回答，`replacement`
//   是 null）。等着再试时按了 Esc、没有东西可压缩的，后面不再写什么。
// - `model_change`、`thinking_level_change` 是现在的模型、思考深度，`session_info` 是用 /name 起的名字。
// - `edit` 的结果里有 `details.patch`（带行号的补丁）；`bash` 的退出码不是 0 时写在输出末尾。
// - 图在 `content` 里：`{"type":"image","data":…,"mimeType":…}`，人附的和 `read` 读出来的都是。
"use strict";

const fs = require("node:fs");

const { entries, peek } = require("./jsonl.js");

const OUTPUT_MAX = 64 * 1024;
/** 人说的话、起的名字：先照字面挑出来，再解析 */
const FROM_USER = (line) => line.includes('"role":"user"');
const NAMED = (line) => line.includes('"type":"session_info"');
/** `/skill:名字` 展开成的整篇说明，后面跟着人写的 */
const SKILL = /^<skill name="([^"]+)" location="[^"]*">\n[^]*?\n<\/skill>(?:\n\n([^]+))?$/;
/** 按了停止，记成一条出错，写的是这样一句 */
const ABORTED = /^(?:This operation|Request) was aborted\.?$/;
/** `bash` 的输出末尾 */
const EXITED = /\n*Command exited with code (-?\d+)$/;

function clip(text) {
  return text.length > OUTPUT_MAX ? text.slice(text.length - OUTPUT_MAX) : text;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

/** 人说的那句话：用了技能的还写成敲进去的样子。 */
function saidIn(content) {
  const text = textOf(content);
  const [, skill, more] = SKILL.exec(text) ?? [];
  return skill ? `/skill:${skill}${more ? ` ${more.trim()}` : ""}` : text;
}

function pictures(content) {
  return (Array.isArray(content) ? content : []).filter((part) => part.type === "image");
}

/** 内容里的图，编号是 `<这一条的 id>#<第几张>`。只写编号和格式，要看时再取（[image]）。 */
function imagesOf(id, content) {
  const images = pictures(content);
  return images.length > 0 ? { images: images.map((part, index) => ({ id: `${id}#${index}`, mime: part.mimeType ?? "" })) } : {};
}

/** 记录里的一张图；没有是 null。 */
async function image(file, id) {
  const [, wanted, index] = /^(.*)#(\d+)$/.exec(id) ?? [];
  if (!wanted) return null;
  for await (const { id: one, message } of entries(file, (line) => line.includes(wanted))) {
    const part = one === wanted && pictures(message?.content)[index];
    if (part) return { mime: part.mimeType ?? "", data: part.data };
  }
  return null;
}

/** 一段字的各行：空的没有行，末尾的换行不另算一行。 */
function linesOf(text) {
  const all = String(text ?? "");
  return all === "" ? [] : all.replace(/\r?\n$/, "").split("\n");
}

/** 读了哪几行；整个读的是空的。 */
function span(offset, limit) {
  if (!offset && !limit) return "";
  const from = Number(offset) || 1;
  return limit ? `${from}-${from + Number(limit) - 1}` : `${from}-`;
}

/** 一处处改动，算上加了、减了几行。 */
function changed(path, op, hunks) {
  const count = (sign) => hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.startsWith(sign)).length, 0);
  return { path, op, hunks, added: count("+"), removed: count("-") };
}

/** 补丁里的一处处改动，带着真的行号。不是补丁的是空的。 */
function hunksOf(patch) {
  const hunks = [];
  for (const line of String(patch ?? "").split("\n")) {
    const [, before, after] = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line) ?? [];
    if (before) hunks.push({ old_start: Number(before), new_start: Number(after), lines: [] });
    else if (hunks.length > 0 && /^[ +-]/.test(line)) hunks.at(-1).lines.push(line);
  }
  return hunks;
}

/** 一次工具调用 → 条目的内容。 */
function toolBody(name, args) {
  const input = JSON.stringify(args ?? {});
  const target = String(args?.path ?? args?.file_path ?? "");
  switch (name) {
    case "bash":
      return { kind: "command", command: String(args?.command ?? ""), output: "" };
    case "read":
      return { kind: "tool", class: "read", name, target, detail: span(args?.offset, args?.limit), output: "" };
    case "ls":
    case "find":
      return { kind: "tool", class: "list", name, target: String(args?.pattern ?? target), detail: args?.pattern ? target : "", output: "" };
    case "grep":
      return { kind: "tool", class: "search", name, target: String(args?.pattern ?? ""), detail: target, output: "" };
    case "write":
      return { kind: "edit", files: [changed(target, "add", [{ old_start: 0, new_start: 1, lines: linesOf(args?.content).map((line) => `+${line}`) }])], output: "" };
    case "edit": {
      // 一处或几处「把这段换成那段」
      const edits = Array.isArray(args?.edits) ? args.edits : [{ oldText: args?.oldText, newText: args?.newText }];
      const hunks = edits.map((edit) => ({
        old_start: 0,
        new_start: 0,
        lines: [
          ...linesOf(edit.oldText).map((line) => `-${line}`),
          ...linesOf(edit.newText).map((line) => `+${line}`),
        ],
      }));
      return { kind: "edit", files: [changed(target, "update", hunks)], output: "" };
    }
    default: {
      // MCP 的工具叫 `mcp__<服务>__<工具>`
      const mcp = name.startsWith("mcp__");
      return { kind: "tool", class: mcp ? "mcp" : "other", name, target: mcp ? name.slice("mcp__".length).replace("__", " · ") : target, input, output: "" };
    }
  }
}

/** 结果写进哪次调用：那一条里要换的几样。 */
function resultBody(item, { id, message }) {
  const text = textOf(message.content);
  if (item.kind === "command") {
    const found = EXITED.exec(text);
    const output = found ? text.slice(0, found.index) : text;
    const exit = found ? Number(found[1]) : message.isError ? undefined : 0;
    return { output: output === "(no output)" ? "" : clip(output), ...(exit === undefined ? {} : { exit }) };
  }
  if (item.kind === "edit") {
    const [{ path, op }] = item.files;
    const hunks = hunksOf(message.details?.patch);
    return { output: message.isError ? clip(text) : "", ...(hunks.length > 0 ? { files: [changed(path, op, hunks)] } : {}) };
  }
  return { output: clip(text), ...imagesOf(id, message.content) };
}

/** 出错归成哪一类。原话里多半有状态码：`Anthropic API error (529): …`、`429 {…}`。先看说得最明白的。 */
const KINDS = [
  ["limit", /usage.?limit|insufficient_quota|exceeded your current quota|quota exceeded|out of budget|available balance|credit balance|billing/i],
  ["rate_limited", /rate.?limit|too many requests|throttl/i],
  ["context_full", /(?:prompt|input).{0,40}too l(?:ong|arge)|request_too_large|context.?(?:length|window|size)|maximum prompt length|maximum allowed input length|exceeds max length|range of input length|too many tokens|token limit exceeded|reduce the length/i],
  ["auth", /\b40[13]\b|api key|unauthorized|authentication|permission.?denied|not logged in|log ?in\b/i],
  ["rate_limited", /\b429\b/],
  ["overloaded", /\b5(?:03|29)\b|overloaded|server_busy|currently busy|high demand|at capacity|service.?unavailable/i],
  ["network", /network|connection|connect\b|closed|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONN|socket|timed? ?out|terminated|ended (?:without|before)|before headers/i],
  ["server", /\b5\d\d\b|server.?error|internal.?error|provider.?returned/i],
];

/** 出错的一条里写什么。`at` 是出错的时刻：额度用完的，原话里有的写着过多少分钟再试。 */
function errorBody(text, at) {
  const [fail] = KINDS.find(([, pattern]) => pattern.test(text)) ?? [];
  const wait = fail === "limit" && /try again in ~?(\d+) min/i.exec(text);
  return { kind: "error", text, ...(fail ? { fail } : {}), ...(wait ? { resets: Math.round(at / 1000) + Number(wait[1]) * 60 } : {}) };
}

/** 从头读一份记录的，见 jsonl.js 的 `Book`。 */
function reader(items) {
  // 调用的编号 → 条目的编号；还没等到结果的几条
  const calls = new Map();
  const waiting = new Set();
  let info = { turn: 0 };
  let last;
  let turn = 0;
  let began = 0;
  // 最后一条回答，等着看是不是这一轮的末尾：`{entry, at, end, again}`，`again` 是程序去掉了它、要再来一次
  let ending = null;
  // 已经当成末尾放进去了的那一条，同上
  let ended = null;
  // 这一轮里自己重试过几次
  let retries = 0;

  const tell = (more) => {
    info = { ...info, ...more };
    items.info = info;
  };
  tell({});

  const put = (id, at, body, status = "done") => items.put({ id, turn, at, status, ...body });

  const begin = (at) => {
    [turn, began, retries, ended] = [turn + 1, at, 0, null];
    items.open = true;
  };

  const close = (at, stop) => {
    items.put({ id: `t${turn}`, turn, at, end: at, status: "done", kind: "turn", ms: Math.max(0, at - began), stop });
    items.open = false;
    // 被打断的：没等到结果的调用
    for (const id of waiting) items.put({ ...items.get(id), status: "stopped" });
    waiting.clear();
  };

  /** 一条回答里的思考、说的话、调用。 */
  const parts = ({ id: entry, message }, at) => {
    (message.content ?? []).forEach((part, index) => {
      const id = `${entry}.${index}`;
      if (part.type === "thinking" && part.thinking) put(id, at, { kind: "reasoning", text: part.thinking });
      else if (part.type === "text" && part.text) put(id, at, { kind: "assistant", text: part.text });
      else if (part.type === "toolCall") {
        const call = part.id ?? id;
        put(call, at, toolBody(String(part.name ?? ""), part.arguments), "running");
        calls.set(part.id, call);
        waiting.add(call);
      }
    });
  };

  /** 等着看的那条就是这一轮的末尾。 */
  const finish = () => {
    const { entry, at, end } = ending;
    [ended, ending] = [ending, null];
    parts(entry, at);
    const { stopReason, errorMessage } = entry.message;
    const aborted = stopReason === "aborted" || ABORTED.test(errorMessage ?? "");
    if (aborted || stopReason !== "error") return close(end, aborted ? "interrupted" : "done");
    const body = errorBody(String(errorMessage ?? ""), end);
    put(`${entry.id}.error`, end, { ...body, ...(retries > 0 ? { retries } : {}) });
    close(end, ["limit", "auth"].includes(body.fail) ? body.fail : "error");
  };

  const messages = {
    user({ id, message }, at) {
      // 干活时插进来的一句，等手上的调用都有了结果才写，还算这一轮。有没结果的：上一轮没写完就说了下一句
      if (items.open && waiting.size > 0) close(at, "interrupted");
      if (!items.open) begin(at);
      put(id, at, { kind: "user", text: saidIn(message.content), ...imagesOf(id, message.content) });
    },

    assistant(entry, at) {
      const { message } = entry;
      // 没人说话自己接着干的（扩展叫的）
      if (!items.open) begin(at);
      tell({ turn, ...(message.usage?.totalTokens ? { context: { used: message.usage.totalTokens, max: 0 } } : {}) });
      if (message.stopReason === "toolUse") parts(entry, at);
      else ending = { entry, at, end: message.timestamp && message.durationMs ? message.timestamp + message.durationMs : at, again: false };
    },

    toolResult(entry, at) {
      const { message } = entry;
      const call = calls.get(message.toolCallId);
      if (call === undefined) return;
      waiting.delete(call);
      const item = items.get(call);
      const status = !message.isError ? "done" : /Command aborted$/.test(textOf(message.content)) ? "stopped" : "failed";
      items.put({ ...item, ...resultBody(item, entry), status, end: at });
    },

    // 人用 `!`（`!!`：不交给模型）运行的命令，自成一轮；干活时运行的算这一轮
    bashExecution({ id, message }, at) {
      const alone = !items.open;
      if (alone) begin(at);
      const { command, output, exitCode: exit, cancelled, excludeFromContext: apart } = message;
      put(`${id}:said`, at, { kind: "user", text: `${apart ? "!!" : "!"}${command ?? ""}` });
      put(id, at, { kind: "command", command: String(command ?? ""), output: clip(String(output ?? "")), ...(Number.isInteger(exit) ? { exit } : {}) }, cancelled ? "stopped" : exit ? "failed" : "done");
      if (alone) close(at, "done");
    },
  };

  const others = {
    message: (entry, at) => Object.hasOwn(messages, entry.message?.role) && messages[entry.message.role](entry, at),
    model_change: ({ provider, modelId }) => tell({ model: `${provider}/${modelId}` }),
    thinking_level_change: ({ thinkingLevel }) => tell({ effort: thinkingLevel }),
    // 空的是去掉了名字
    session_info: ({ name }) => tell({ title: String(name ?? "").trim() || undefined }),
    compaction: ({ id }, at) => put(id, at, { kind: "notice", text: "对话已压缩", text_en: "Conversation compacted" }),
    branch_summary: ({ id }, at) => put(id, at, { kind: "notice", text: "已总结离开的分支", text_en: "Summarized the branch you left" }),
    // 扩展给人看的话
    custom_message: ({ id, content, display }, at) => display && textOf(content).trim() !== "" && put(id, at, { kind: "notice", text: textOf(content).trim() }),
  };

  return {
    /** 现在这一支：从最后一条往上走到头。 */
    pick(all) {
      const known = new Map(all.filter((one) => one.id && one.type !== "session").map((one) => [one.id, one]));
      const branch = [];
      for (let one = [...known.values()].at(-1); one; one = known.get(one.parentId)) {
        branch.push(one);
        // 坏了的记录里绕成一圈的，走到走过的为止
        known.delete(one.id);
      }
      return branch.reverse();
    },

    add(entry) {
      if (!entry.id || entry.type === "session") return true;
      // 回到前面另起了一支
      if (last !== undefined && entry.parentId !== last) return false;
      const role = entry.type === "message" ? entry.message?.role : "";
      const redone = entry.type === "context_edit" && entry.replacement === null ? entry.targetId : undefined;
      // 当成末尾放进去了，其实要再来、又接着答了：从头再读
      if (ended && (ended.again ? role === "assistant" : redone === ended.entry.id)) return false;
      last = entry.id;
      if (ending) {
        if (redone === ending.entry.id) ending.again = true;
        else if (!ending.again || role === "user") finish();
        else if (role === "assistant") {
          // 再来的这一次：上一次的不算了
          if (ending.entry.message.stopReason === "error") retries += 1;
          ending = null;
        }
      }
      if (Object.hasOwn(others, entry.type)) others[entry.type](entry, Date.parse(entry.timestamp) || 0);
      return true;
    },

    /** 读到末尾了：等着看的那条，程序没说要再来的、已经停着的，就是这一轮的末尾。 */
    end(stopped) {
      if (ending && (stopped || !ending.again)) finish();
    },
  };
}

/** 各份记录的标题：文件 → {stamp, title} */
const titles = new Map();

/** 一份记录的标题：用 /name 起的名字，没有的是第一句话的开头。还没说话的是空的。文件没变的用上次的。 */
async function title(file) {
  const { size, mtimeMs } = await fs.promises.stat(file);
  const stamp = `${size}:${mtimeMs}`;
  const kept = titles.get(file);
  if (kept?.stamp === stamp) return kept.title;
  let first;
  let name = "";
  for await (const entry of entries(file, (line) => (first === undefined && FROM_USER(line)) || NAMED(line))) {
    if (entry.type === "session_info") name = String(entry.name ?? "").trim();
    else if (entry.message?.role === "user") first ??= saidIn(entry.message.content).trim().split("\n")[0].slice(0, 80);
  }
  titles.set(file, { stamp, title: name || first || "" });
  return titles.get(file).title;
}

/** 一份记录里人最后说的几句话（各取第一行），早的在前。只看末尾一段。 */
function said(file, count) {
  return peek(file, 512 * 1024, { end: true, only: FROM_USER })
    .filter(({ message }) => message?.role === "user")
    .map(({ message }) => saidIn(message.content).trim().split("\n")[0])
    .filter(Boolean)
    .slice(-count);
}

module.exports = { image, reader, said, title };
