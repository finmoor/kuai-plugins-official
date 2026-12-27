// 读 CodeBuddy Code 存的会话记录（一行一条 JSON），出对话的条目。
//
// 记录的写法（2.191.3 上核对过）：
//
// - `message`：`role` 是 `user`（`content` 里 `input_text`）、`assistant`（`output_text`）。在程序里运行的命令
//   （`/model`、`/clear`）也记成 `user`，内容是 `<command-name>`、`<local-command-stdout>`、
//   `<system-reminder …>`，不算人说的话。用 `!` 运行的是 `<bash-input>` 和跟着的 `<bash-stdout>`，不交给模型。
// - `reasoning`（`rawContent` 里是想的过程）、`function_call`（`callId`、`name`、`arguments` 是一段 JSON）、
//   `function_call_result`（`status`：`completed`、`incomplete`；`toolResult.rawResponse` 里是各工具自己的结果）。
// - `turn-metrics`：一轮做完了。人拒绝了一次调用、按了停止、出了错的没有这一条：后两样另写一条 `assistant`，
//   `providerData.error` 里是原因。
// - 干活时插进来的一句也是 `user`，带着 `startsNewUserRequest: false`。
// - 图另存成文件：`{"type":"image_blob_ref","mime":…,"blob_path":…}`，在 `content` 里，或者在结果的 `output.text`
//   （一段 JSON）里。`ViewImage` 的结果只有字，图是参数里的 `image_path`。
// - 压缩了对话：两条带 `isCompactInternal` 的 `user`，是摘要和「接着做」。
// - 默认的工具模式下，模型调的是 `REPL`：一段调 `Bash`、`Write` 这些的代码；结果里 `replToolCalls` 列着实际
//   调了哪几个。
// - 派到后台的子代理：`Agent` 的结果马上就有，`toolResult.subAgent` 里 `descriptor.mode` 是 `background`。它的记录在
//   这份旁边（[`subFile`]），写法一样。它回的话、它做完了的通知都记成 `user`，内容是 `<teammate-message
//   teammate_id="谁">…</teammate-message>`，一条里可能有几段；派它的话在它的记录里也是这样写的。
// - 后台的命令有了结果也是一条 `user`：`<task-notification>`，`tool-use-id` 是哪次调用。另写一条 `source` 是
//   `background-task` 的 `turn-metrics`，不是一轮做完了。
// - 被这些叫起来接着答的，答完不写 `turn-metrics`：看最后那次回答的 `finish_reason`。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { peek } = require("./jsonl.js");

const OUTPUT_MAX = 64 * 1024;
const IMAGE_MAX = 32 * 1024 * 1024;
const MIMES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp" };
// 程序自己记的、不是人说的话
const LOCAL = /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|teammate-message|task-notification)\b/;
/** 子代理之间、系统发来的话 */
const LETTER = /<teammate-message((?:\s+[\w-]+="[^"]*")*)\s*>\n?([^]*?)\n?<\/teammate-message>/g;
/** 派活的那个在这里叫什么 */
const LEAD = "team-lead";
/** 系统说子代理怎么样了：`Teammate "helper" completed successfully.`，没有团队的写 `Background agent` */
const SETTLED = /^\[Framework Auto-Notification\]\s*(?:Teammate|Background agent) "(.+?)" (completed|failed|was cancelled|was stopped)\b/;
const ENDED = { completed: "done", failed: "failed", "was cancelled": "stopped", "was stopped": "stopped" };
/** 人用 `!` 运行的命令，和它的输出（没有转义） */
const TYPED = /^<bash-input>([^]*)<\/bash-input>$/;
const PRINTED = /^<bash-stdout>([^]*)<\/bash-stdout><bash-stderr>([^]*)<\/bash-stderr>$/;
/** 程序夹在人说的话前面、给模型看的一段 */
const HINT = /^\s*<system-reminder\b[^>]*>[^]*<\/system-reminder>\s*$/;
const DECLINED = /^The user (declined|doesn't want)/;
/** 按了停止，记成一条出错，写的是这一句 */
const INTERRUPTED = "Interrupted by user";
/** 出错的业务编号：额度用完了的（程序里叫 `UsageLimit…`）、上下文满了的 */
const SPENT = new Set([14001, 14002, 14012, 14013, 14014, 14018, 14019, 14022, 14023, 14024]);
const TOO_LONG = 11115;
/** 待办清单的几个工具：每次的结果里都带着整张清单 */
const LISTS = new Set(["TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "TodoWrite"]);
const STATES = { completed: "done", in_progress: "active" };
/** 不知道是哪一步起的后台任务，它的结果只写一行、最多这么多字 */
const SUMMARY_MAX = 120;
/** 子代理最近的几步 */
const STEPS = 20;

function clip(text) {
  return text.length > OUTPUT_MAX ? text.slice(text.length - OUTPUT_MAX) : text;
}

function textOf(content, type) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part.type === type && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/** 工具结果里的各段；不是一段段的是 null。 */
function partsOf(entry) {
  const raw = typeof entry.output === "string" ? entry.output : entry.output?.text;
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.startsWith("[") || !raw.includes("image_blob_ref")) return null;
  try {
    const parts = JSON.parse(raw);
    return Array.isArray(parts) ? parts : null;
  } catch {
    return null;
  }
}

/** 一条里的图，各在哪个文件。 */
function pictures(entry) {
  if (entry.type === "function_call") {
    const file = entry.name === "ViewImage" ? parse(entry.arguments).image_path : undefined;
    const mime = typeof file === "string" ? MIMES[path.extname(file).toLowerCase()] : undefined;
    return mime && fs.existsSync(file) ? [{ mime, file }] : [];
  }
  const parts = entry.type === "message" ? entry.content : partsOf(entry);
  return (Array.isArray(parts) ? parts : [])
    .map((part) => (part?.type === "input_image" ? part.image : part))
    .filter((part) => part?.type === "image_blob_ref" && typeof part.blob_path === "string" && /^image\//.test(part.mime))
    .map((part) => ({ mime: part.mime, file: part.blob_path }));
}

/** 编号是 `<这一条的 id>#<第几张>`。只写编号和格式，要看时再取（[image]）。 */
function imagesOf(entry) {
  const images = pictures(entry);
  return images.length > 0 ? { images: images.map(({ mime }, index) => ({ id: `${entry.id}#${index}`, mime })) } : {};
}

/** 记录里的一张图；没有是 null，太大的写着 `big`。 */
function image(file, id) {
  const [, wanted, index] = /^(.+)#(\d+)$/.exec(id) ?? [];
  if (!wanted) return null;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes(wanted)) continue;
    const entry = parse(line);
    const found = entry.id === wanted && pictures(entry)[index];
    if (!found) continue;
    try {
      if (fs.statSync(found.file).size > IMAGE_MAX) return { big: true };
      return { mime: found.mime, data: fs.readFileSync(found.file).toString("base64") };
    } catch {
      return null;
    }
  }
  return null;
}

/** 人说的话；程序自己记的那几种是 null。 */
function said(entry) {
  if (entry.type !== "message" || entry.role !== "user" || entry.providerData?.isCompactInternal || entry.providerData?.isMeta) return null;
  // 话里写着 `@文件` 的，文件的内容、说明各是单独的一段
  const own = (part) => part.type !== "input_text" || !HINT.test(part.text ?? "");
  const content = Array.isArray(entry.content) ? entry.content.filter(own) : entry.content;
  const images = pictures(entry).length;
  // 贴图的地方留着记号，张数对得上的才是
  const marks = /\[Image #\d+\] ?/g;
  const whole = textOf(content, "input_text").trim();
  const text = images > 0 && whole.match(marks)?.length === images ? whole.replace(marks, "").trim() : whole;
  if (text === "") return images > 0 ? "" : null;
  if (LOCAL.test(text)) return null;
  const typed = TYPED.exec(text);
  return typed ? `!${typed[1].trim()}` : text;
}

/** 一条里别的代理、系统发来的几段：`{from, text}`。商量关掉这类给程序看的（一段 JSON）不算。 */
function lettersIn(entry) {
  const text = textOf(entry.content, "input_text");
  return [...text.matchAll(LETTER)]
    .map(([, attributes, body]) => ({ from: /\bteammate_id="([^"]*)"/.exec(attributes)?.[1] ?? "", text: body.trim() }))
    .filter(({ text: body }) => body !== "" && typeof parse(body).type !== "string");
}

/** `<名字>…</名字>` 里面的字。 */
function tag(text, name) {
  return new RegExp(`<${name}>([^]*?)</${name}>`).exec(text)?.[1].trim() ?? "";
}

/** 出错归成哪一类。 */
function blame({ code, status, message, isNetworkError, isStreamTimeout }) {
  if (SPENT.has(Number(code))) return "limit";
  if (Number(code) === TOO_LONG || /\btoo long\b|maximum context length/i.test(message)) return "context_full";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  if (status === 503 || status === 529) return "overloaded";
  if (isNetworkError || isStreamTimeout) return "network";
  return status >= 500 ? "server" : "other";
}

function parse(json) {
  try {
    const value = JSON.parse(json);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** 转义过的字换回来。 */
function unescaped(text) {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

/** 一段字的各行：空的没有行，末尾的换行不另算一行。 */
function linesOf(text) {
  const all = String(text ?? "");
  return all === "" ? [] : all.replace(/\r?\n$/, "").split("\n");
}

function diffLines(before, after) {
  return [...linesOf(before).map((line) => `-${line}`), ...linesOf(after).map((line) => `+${line}`)];
}

/** 一次工具调用 → 条目的内容。工具名和参数同 Claude Code 的写法。 */
function toolBody(name, args) {
  const target = String(args.file_path ?? args.path ?? args.notebook_path ?? "");
  switch (name.toLowerCase()) {
    case "bash":
    case "powershell":
      return {
        kind: "command",
        command: String(args.command ?? ""),
        ...(args.description ? { detail: String(args.description) } : {}),
        ...(args.run_in_background === true ? { background: true } : {}),
        output: "",
      };
    case "read":
      return { kind: "tool", class: "read", name, target, detail: args.offset ? `${args.offset}-${args.limit ? args.offset + args.limit - 1 : ""}` : "", output: "" };
    case "viewimage":
      return { kind: "tool", class: "read", name, target: String(args.image_path ?? target), detail: String(args.query ?? ""), output: "" };
    case "exitplanmode":
      return { kind: "plan", text: "" };
    case "askuserquestion": {
      const questions = Array.isArray(args.questions) ? args.questions : [];
      return { kind: "tool", class: "other", name, target: questions.map((one) => String(one?.question ?? "")).join(" / "), output: "" };
    }
    // 先找出来再调的工具，里面写着调的是哪个
    case "deferexecutetool":
      return typeof args.toolName === "string" ? toolBody(args.toolName, args.params ?? {}) : { kind: "tool", class: "other", name, output: "" };
    case "glob":
    case "ls":
      return { kind: "tool", class: "list", name, target: String(args.pattern ?? target), detail: args.pattern ? target : "", output: "" };
    case "grep":
      return { kind: "tool", class: "search", name, target: String(args.pattern ?? ""), detail: target, output: "" };
    case "webfetch":
      return { kind: "tool", class: "fetch", name, target: String(args.url ?? ""), detail: String(args.prompt ?? ""), output: "" };
    case "websearch":
      return { kind: "tool", class: "web", name, target: String(args.query ?? ""), output: "" };
    case "task":
    case "agent":
      return { kind: "tool", class: "agent", name, target: String(args.description ?? ""), detail: String(args.subagent_type ?? ""), output: "" };
    case "sendmessage":
      return { kind: "tool", class: "other", name, target: String(args.recipient ?? ""), detail: String(args.summary ?? ""), input: String(args.content ?? args.message ?? ""), output: "" };
    case "write": {
      const lines = linesOf(args.content);
      return {
        kind: "edit",
        files: [{ path: target, op: "add", hunks: [{ old_start: 0, new_start: 1, lines: lines.map((line) => `+${line}`) }], added: lines.length, removed: 0 }],
        output: "",
      };
    }
    case "edit":
    case "multiedit": {
      const edits = Array.isArray(args.edits) ? args.edits : [{ old_string: args.old_string, new_string: args.new_string }];
      const hunks = edits.map((edit) => ({ old_start: 0, new_start: 0, lines: diffLines(edit.old_string, edit.new_string) }));
      const count = (sign) => hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.startsWith(sign)).length, 0);
      return { kind: "edit", files: [{ path: target, op: "update", hunks, added: count("+"), removed: count("-") }], output: "" };
    }
    default: {
      const mcp = name.startsWith("mcp__");
      const first = Object.values(args).find((value) => typeof value === "string") ?? "";
      return {
        kind: "tool",
        class: mcp ? "mcp" : "other",
        name,
        target: mcp ? name.slice("mcp__".length).replace("__", " · ") : first.slice(0, 200),
        ...(Object.keys(args).length > 0 ? { input: JSON.stringify(args, null, 2) } : {}),
        output: "",
      };
    }
  }
}

/**
 * `REPL` 的那段代码只调了一个工具（`return await Bash({ command: "…" });`）：工具名和参数。参数是 JS 的写法，
 * 键补上引号以后读得出的才算；读不出、调了几个的是 null。
 */
function single(code) {
  const found = /^\s*(?:return\s+)?(?:await\s+)?([A-Z]\w*)\(\s*(\{[\s\S]*\})\s*\)\s*;?\s*$/.exec(code);
  if (!found) return null;
  try {
    const args = JSON.parse(found[2].replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":'));
    return args && typeof args === "object" ? { name: found[1], args } : null;
  } catch {
    return null;
  }
}

function callBody(name, args) {
  if (name !== "REPL") return toolBody(name, args);
  const code = String(args.code ?? "");
  const inner = single(code);
  if (inner) return toolBody(inner.name, inner.args);
  return { kind: "tool", class: "other", name, target: String(args.description ?? ""), input: code, output: "" };
}

/**
 * 调用的结果里给人看的字。直接调的工具：程序自己画的那一段（`renderer`），没有就是交给模型的原文；`REPL` 的是
 * `{"result": …, "stdout": …, "stderr": …}`。
 */
function resultText(entry) {
  const raw = typeof entry.output === "string" ? entry.output : String(entry.output?.text ?? "");
  if (entry.name !== "REPL") {
    const { renderer, content, backgroundTask, subAgent } = entry.providerData?.toolResult ?? {};
    // 给模型看的说明，不是结果
    if (backgroundTask || entry.name === "EnterPlanMode") return "";
    // 找文件、找字：一行一个
    if (Array.isArray(content)) return content.filter((line) => typeof line === "string").join("\n");
    // 带着图的：只要里面的字
    const parts = partsOf(entry);
    if (parts) return textOf(parts, "text");
    if (inBackground(entry)) return "";
    if (subAgent) return raw.replace(/\s*\[Agent ID: [^\]]*\]\s*$/, "");
    if (renderer?.type === "text" && typeof renderer.value === "string") {
      // 带颜色的转义序列去掉
      return renderer.value === "(No content)" ? "" : renderer.value.replace(/\u001b\[[0-9;]*m/g, "");
    }
    const wrong = /^<tool_use_error>([^]*)<\/tool_use_error>$/.exec(raw);
    return wrong ? wrong[1] : raw.replace(/\n?<system-reminder\b[^>]*>[^]*?<\/system-reminder>\s*$/, "");
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!value || typeof value !== "object") return raw;
  const parts = [];
  const add = (text) => {
    if (typeof text === "string" && text.trim() !== "") parts.push(text.replace(/\n$/, ""));
  };
  const result = value.result;
  if (typeof result === "string") add(result);
  else if (result && typeof result === "object" && ("stdout" in result || "stderr" in result)) {
    add(result.stdout);
    add(result.stderr);
  } else if (result !== undefined && result !== null) add(JSON.stringify(result, null, 2));
  add(value.stdout);
  add(value.stderr);
  return parts.join("\n");
}

/** 这个对话的计划写在哪个文件：记录里最近一次写进 `dir` 的。没有是空的。 */
function planFile(file, dir) {
  let lines = [];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    // 还没说过话
  }
  for (const line of lines.reverse()) {
    if (!line.includes('"function_call"') || !line.includes("plans")) continue;
    const { name, arguments: args } = parse(line);
    const target = callBody(String(name ?? ""), parse(args)).files?.[0].path;
    if (target && path.relative(dir, path.dirname(path.resolve(target))) === "") return target;
  }
  return "";
}

/** 一步只画一行：做什么、对谁。 */
function brief(body) {
  if (body.kind === "command") return { kind: "command", command: body.command.split("\n")[0].slice(0, 300) };
  if (body.kind === "edit") return { kind: "edit", files: body.files.map(({ path: file, op, added, removed }) => ({ path: file, op, added, removed })) };
  if (body.kind === "tool") return { kind: "tool", class: body.class, name: body.name, target: body.target ?? "" };
  return { kind: "tool", class: "other", name: "ExitPlanMode", target: "" };
}

/** 这次派出去的子代理在后台跑，结果只说派出去了。 */
function inBackground(entry) {
  const { subAgent, renderer } = entry.providerData?.toolResult ?? {};
  return subAgent?.descriptor?.mode === "background" || renderer?.type === "team-member-spawned";
}

/** 这份是子代理的记录。 */
const isSub = (file) => path.basename(path.dirname(file)) === "subagents";

/** 编号是 `id` 的子代理的记录：在 `<会话号>/subagents/` 里，子代理再派出去的也在那里。编号不像样的是空的。 */
function subFile(file, id) {
  if (!/^[\w-]+$/.test(id)) return "";
  return path.join(isSub(file) ? path.dirname(file) : path.join(file.replace(/\.jsonl$/, ""), "subagents"), `${id}.jsonl`);
}

/** 子代理发给派它的那个的：当成它的回答，不当成一步。 */
const isReply = ({ name, arguments: args }) => name === "SendMessage" && parse(args).recipient === LEAD;

/** 数过步数的几份：文件 → {stamp, steps} */
const counted = new Map();

/** 子代理做了哪几步、最近一次动是什么时候。读不到的是 null。 */
function stepsOf(file, id) {
  const own = subFile(file, id);
  try {
    const { size, mtimeMs } = fs.statSync(own);
    const stamp = `${size}:${mtimeMs}`;
    if (counted.get(own)?.stamp !== stamp) counted.set(own, { stamp, last: Math.round(mtimeMs), steps: readSteps(own, id) });
    return counted.get(own);
  } catch {
    return null;
  }
}

function readSteps(own, id) {
  const lines = fs.readFileSync(own, "utf8").split("\n");
  const steps = new Map();
  for (const line of lines) {
    const entry = parse(line);
    const at = Number(entry.timestamp) || 0;
    if (entry.type === "function_call" && !isReply(entry)) {
      steps.set(entry.callId, { id: `${id}.${steps.size + 1}`, turn: 0, at, status: "running", ...brief(callBody(String(entry.name ?? ""), parse(entry.arguments))) });
    } else if (entry.type === "function_call_result" && steps.has(entry.callId)) {
      Object.assign(steps.get(entry.callId), { status: entry.status === "completed" ? "done" : "failed", end: at });
    }
  }
  return { id, total: steps.size, steps: [...steps.values()].slice(-STEPS) };
}

/** 派到后台、还没做完的子代理，写成 `info.subs`。`items` 是 [`reader`] 读出来的。 */
function subsOf(file, items) {
  return [...(items.behind?.values() ?? [])].map(({ id, name, title, at }) => {
    const { steps, last } = stepsOf(file, id) ?? {};
    return { id, ...(name ? { name } : {}), title, at, steps: steps?.total ?? 0, last: last ?? at };
  });
}

/** 从头读一份记录的，见 jsonl.js 的 `Book`。`file` 是哪一份。 */
function reader(items, file = "") {
  // 调用的编号 → 条目的编号；还没等到结果的几条
  const calls = new Map();
  const waiting = new Set();
  // 待办清单的几次调用，等结果；清单放在哪一条里，后面还没有别的就接着改它
  const lists = new Map();
  let list = "";
  let last = "";
  // 写过的计划：文件 → 内容
  const plans = new Map();
  let plan = "";
  let turn = 0;
  let began = 0;
  // 这一轮不是人说了话起的：答完不写 `turn-metrics`。子代理的都不写
  const sub = isSub(file);
  let woken = false;
  // 派到后台的子代理：它在这里叫什么 → {id, name, title, at, call}，`name` 是派它时起的名字，`call` 是派它的那一步；
  // 还没做完的另放一份给 [`subsOf`]
  const mates = new Map();
  items.behind = new Map();
  // 子代理的回话，等着的结果不要
  const replies = new Set();

  const tell = (more) => {
    items.info = { turn: 0, ...items.info, ...more };
  };
  tell({});

  const put = (item) => {
    if (!items.get(item.id)) last = item.id;
    items.put(item);
  };

  const close = (at, stop, ms) => {
    put({ id: `t${turn}`, turn, at, end: at, status: "done", kind: "turn", ms: ms ?? Math.max(0, at - began), stop });
    items.open = false;
    // 停下的这一轮里没等到结果的调用
    for (const id of waiting) items.put({ ...items.get(id), status: "stopped" });
    waiting.clear();
  };

  const begin = (at, own = false) => {
    [turn, began, woken] = [turn + 1, at, own || sub];
    items.open = true;
  };

  /** 停着的时候程序自己接着答了：后台的有了结果，叫它看看。 */
  const wake = (at) => {
    if (!items.open) begin(at, true);
  };

  /** 派它的那一步改几样，步数也重新数。 */
  const report = ({ id, call }, more) => {
    const item = items.get(call);
    const steps = stepsOf(file, id)?.steps;
    if (item) items.put({ ...item, ...(steps ? { sub: steps } : {}), ...more(item) });
  };

  /** 别的代理、系统发来的一段。 */
  const heard = ({ from, text }, id, at) => {
    const settled = from === "system" && SETTLED.exec(text);
    const mate = mates.get(settled ? settled[1] : from);
    if (sub && from === LEAD) {
      if (items.open) close(at, "done");
      begin(at);
      return put({ id, turn, at, status: "done", kind: "user", text });
    }
    if (!mate) return put({ id, turn, at, status: "done", kind: "notice", text: settled || from === "system" ? text.split("\n").filter((line) => line.trim() !== "").slice(settled ? 1 : 0)[0] ?? "" : `${from}：${text}` });
    // 它回的话写成那一步的结果
    const told = settled ? (/\n(?:Result:\n|Error: )([^]+)$/.exec(text)?.[1].trim() ?? "") : text;
    report(mate, ({ output, status }) => ({
      output: clip([output, told === "(no output)" ? "" : told].filter(Boolean).join("\n\n")),
      ...(settled ? { status: ENDED[settled[2]], end: at } : { status }),
    }));
    if (settled) items.behind.delete(mate.id);
  };

  /** 后台的命令有了结果：写回起它的那一步。那一步找不到的写程序的一句总结。 */
  const notified = (text, id, at) => {
    const call = calls.get(tag(text, "tool-use-id"));
    const [status, summary] = [tag(text, "status"), unescaped(tag(text, "summary")).split("\n")[0]];
    const item = items.get(call);
    if (!item) return summary && put({ id, turn, at, status: "done", kind: "notice", text: summary.length > SUMMARY_MAX ? `${summary.slice(0, SUMMARY_MAX)}…` : summary });
    const code = Number(/\bexit code (-?\d+)\)?$/.exec(unescaped(tag(text, "summary")))?.[1] ?? NaN);
    const ended = /^(killed|stopped|cancelled)$/.test(status) ? "stopped" : status === "failed" || code > 0 ? "failed" : "done";
    items.put({ ...item, status: ended, end: at, ...(item.kind === "command" && Number.isInteger(code) ? { exit: code } : {}) });
  };

  // 用 `!` 运行、等着输出的命令：写在哪一条里，是不是自成一轮
  let typed = null;

  /** 用 `!` 运行的命令和它的输出：自成一轮，干活时运行的算这一轮。是的回 true。 */
  const shell = (entry, at) => {
    const text = textOf(entry.content, "input_text").trim();
    const [asked, printed] = [TYPED.exec(text), PRINTED.exec(text)];
    if (asked) {
      const alone = !items.open;
      if (alone) begin(at);
      typed = { id: `${entry.id}:run`, alone };
      put({ id: entry.id, turn, at, status: "done", kind: "user", text: said(entry) });
      put({ id: typed.id, turn, at, status: "running", kind: "command", command: asked[1].trim(), output: "" });
    } else if (printed && typed) {
      const output = [printed[1], printed[2]].map((part) => part.replace(/\n$/, "")).filter((part) => part.trim() !== "");
      put({ ...items.get(typed.id), status: "done", end: at, output: clip(output.join("\n")) });
      if (typed.alone) close(at, "done");
      typed = null;
    }
    return Boolean(asked || printed);
  };

  const kinds = {
    message(entry, at) {
      if (entry.role === "user" && shell(entry, at)) return;
      if (entry.role === "user") {
        if (entry.providerData?.isSummary) put({ id: entry.id, turn, at, status: "done", kind: "notice", text: "对话已压缩", text_en: "Conversation compacted" });
        const whole = textOf(entry.content, "input_text");
        if (whole.includes("<teammate-message")) return lettersIn(entry).forEach((letter, nth) => heard(letter, nth === 0 ? entry.id : `${entry.id}.${nth}`, at));
        if (/^\s*<task-notification>/.test(whole)) return notified(whole, entry.id, at);
        const text = said(entry);
        if (text === null) return;
        // 干活时插进来的一句还算这一轮。别的：上一轮没写完就说了下一句（被打断的）
        if (!items.open || entry.providerData?.startsNewUserRequest !== false) {
          if (items.open) close(at, woken && waiting.size === 0 ? "done" : "interrupted");
          begin(at);
        }
        put({ id: entry.id, turn, at, status: "done", kind: "user", text, ...imagesOf(entry) });
      } else if (entry.role === "assistant" && entry.providerData?.error) {
        const { error } = entry.providerData;
        const text = String(error.message ?? textOf(entry.content, "output_text"));
        // 程序自己会再试的，这一轮还没完
        if (error.networkErrorAutoRetry) return;
        wake(at);
        const fail = blame({ ...error, message: text });
        if (text !== INTERRUPTED) put({ id: entry.id, turn, at, status: "done", kind: "error", text, ...(fail === "other" ? {} : { fail }) });
        if (items.open) close(at, text === INTERRUPTED ? "interrupted" : ["limit", "auth"].includes(fail) ? fail : "error");
      } else if (entry.role === "assistant") {
        const text = textOf(entry.content, "output_text");
        wake(at);
        if (text) put({ id: entry.id, turn, at, status: "done", kind: "assistant", text });
        const used = entry.providerData?.usage?.totalTokens;
        tell({ turn, ...(used ? { context: { used, max: 0 } } : {}) });
        if (woken && waiting.size === 0 && entry.providerData?.rawUsage?.model_calls?.at(-1)?.finish_reason === "stop") close(at, "done");
      }
    },

    reasoning(entry, at) {
      const text = textOf(entry.rawContent, "reasoning_text");
      wake(at);
      if (text) put({ id: entry.id, turn, at, status: "done", kind: "reasoning", text });
    },

    function_call(entry, at) {
      const [name, args] = [String(entry.name ?? ""), parse(entry.arguments)];
      wake(at);
      tell({ turn });
      if (sub && isReply(entry)) {
        replies.add(entry.callId);
        const text = String(args.content ?? args.message ?? "").trim();
        if (text !== "" && !/^shutdown_|_response$/.test(args.type ?? "")) put({ id: entry.id, turn, at, status: "done", kind: "assistant", text });
        return;
      }
      if (LISTS.has(name)) return void lists.set(entry.callId, { id: entry.id, at, name, args });
      const body = callBody(name, args);
      const target = body.files?.[0].path ?? "";
      if (/[\\/]plans[\\/][^\\/]+\.md$/.test(target)) {
        plan = target;
        if (args.content !== undefined) plans.set(plan, String(args.content));
        else if (plans.has(plan) && args.old_string) plans.set(plan, plans.get(plan).replace(String(args.old_string), () => String(args.new_string ?? "")));
      }
      if (body.kind === "plan") body.text = plans.get(plan) ?? "";
      put({ id: entry.id, turn, at, status: "running", ...body, ...(body.kind === "tool" ? imagesOf(entry) : {}) });
      calls.set(entry.callId, entry.id);
      waiting.add(entry.id);
    },

    function_call_result(entry, at) {
      const { rawResponse: own, content, backgroundTask, subAgent } = entry.providerData?.toolResult ?? {};
      if (replies.has(entry.callId)) return;
      const asked = lists.get(entry.callId);
      if (asked && Array.isArray(own?.todos)) {
        const todos = own.todos.map((one) => ({ text: String(one.content ?? ""), state: STATES[one.status] ?? "pending" }));
        if (list === "" || last !== list) list = asked.id;
        put({ id: list, turn, at: items.get(list)?.at ?? asked.at, end: at, status: "done", kind: "todo", todos });
        return;
      }
      // 没办成的照平常的工具写
      if (asked) {
        put({ id: asked.id, turn, at: asked.at, status: "running", ...callBody(asked.name, asked.args) });
        calls.set(entry.callId, asked.id);
      }
      const call = calls.get(entry.callId);
      if (call === undefined) return;
      waiting.delete(call);
      const raw = typeof entry.output === "string" ? entry.output : String(entry.output?.text ?? "");
      const declined = entry.status !== "completed" && DECLINED.test(raw);
      const done = entry.status === "completed" && own?.is_error !== true;
      const item = { ...items.get(call), status: done ? "done" : declined ? "declined" : "failed", end: at };
      if (item.kind === "plan") {
        if (typeof content === "string" && content !== "" && (done || declined)) item.text = content;
      } else {
        item.output = declined ? "" : clip(resultText(entry));
        if (item.kind === "tool") Object.assign(item, imagesOf(entry));
      }
      if (item.kind === "command") {
        if (Number.isInteger(own?.exitCode)) item.exit = own.exitCode;
        if (backgroundTask) item.background = true;
      }
      const id = typeof subAgent?.sessionId === "string" ? subAgent.sessionId : "";
      const did = id && stepsOf(file, id)?.steps;
      if (did) item.sub = did;
      put(item);
      if (id && done && inBackground(entry)) {
        const { agentNickname, description } = subAgent.descriptor ?? {};
        const { name } = parse(entry.providerData.arguments);
        const mate = { id, name: typeof name === "string" ? name : "", title: String(description ?? item.target ?? ""), at, call };
        mates.set(String(agentNickname ?? parse(entry.providerData.toolResult.renderer?.value).name ?? ""), mate);
        items.behind.set(id, mate);
      }
      // 又给做完了的子代理派了活
      const again = item.name === "SendMessage" && done && mates.get(item.target);
      if (again) items.behind.set(again.id, again);
      // 人拒绝了：这一轮就停下
      if (declined && items.open) close(at, "interrupted");
    },

    "turn-metrics"(entry, at) {
      if (items.open && entry.source !== "background-task") close(at, "done", Number(entry.durationMs) || undefined);
    },
  };

  return {
    add(entry) {
      const model = entry.providerData?.model;
      if (typeof model === "string" && model) tell({ model });
      if (Object.hasOwn(kinds, entry.type)) kinds[entry.type](entry, Number(entry.timestamp) || 0);
    },
  };
}

/** 一份记录的标题：程序起的（`ai-title`），没有就是第一句话的开头。没说过话的是空的。 */
function title(file) {
  let first = "";
  let named = "";
  for (const entry of peek(file, 256 * 1024)) {
    if (entry.type === "ai-title" && typeof entry.aiTitle === "string") named = entry.aiTitle;
    else if (!first) first = (said(entry) ?? "").split("\n")[0];
  }
  return (named || first).slice(0, 80);
}

module.exports = { callBody, image, planFile, reader, said, single, subFile, subsOf, title };
