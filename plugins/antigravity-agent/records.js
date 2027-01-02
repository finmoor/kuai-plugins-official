// 读 Antigravity CLI 存的会话记录（`transcript_full.jsonl`、`transcript.jsonl`，一行一步 JSON），出对话的条目。
//
// 记录的写法（1.6.4、1.6.7 上核对过）：每行有 `step_index source type status created_at content`。
//
// - `USER_INPUT`：用户的话在 `<USER_REQUEST>` 里，后面跟着时间、换过的设置这些元数据；附的图在 `media`。
//   规划模式下程序在话前面加 `/plan `。
// - `PLANNER_RESPONSE`：模型这一次说的，说完才写。`thinking`、`content`、`tool_calls`；没有调用的就是这一轮最后
//   的回答。`model` 是 `gemini-4-neon-low`（带着思考深度）。
// - `GENERIC`：一次调用的结果，接在那一步后面，几个调用就依次几行。开头两行是起止时间；人拒绝的 `status` 是
//   `ERROR`，被打断的是 `CANCELED`，这两样以后没有别的行，这一轮就停下。模型正说着时打断的什么都不写，
//   由画面认（main.js）；出错的也不写，只是空着一个步号。命令跑过十来秒转到后台，`status` 是 `RUNNING`，内容里有任务号。
// - `SYSTEM_MESSAGE`：子代理的回话、后台命令的结果（跑完的写 `finished`，停掉的写 `was canceled`）。它会在回答以后把模型
//   叫醒，接着干。程序闲着时人在 `/tasks` 里停掉的不写。
// - `ERROR_MESSAGE`：请求出错、回答不合规矩、被拦下。多半自己重试，接着说的还是这一轮。
// - `CHECKPOINT`：压缩了对话。
//
// 回退对话（/rewind）不改前面的，从退到的那一步起接着写，步号又小回去：后写的算数，见 `pick`。
//
// `transcript.jsonl` 里长的内容截断了，调用的参数是再编码一次的 JSON；`transcript_full.jsonl` 是全的，参数是原样的。
"use strict";

const { fileURLToPath } = require("node:url");

const { peek } = require("./jsonl.js");
const { split } = require("./models.js");

const OUTPUT_MAX = 64 * 1024;
// 读文件、列目录、搜索的结果留开头这么多字
const LISTING_MAX = 8 * 1024;
/** 生成图片的工具 */
const DRAW = "generate_image";
/** 看、停后台命令的工具 */
const MANAGE = "manage_task";
const TODO = { done: "done", skipped: "skipped", failed: "failed", in_progress: "active" };

const tail = (text, max = OUTPUT_MAX) => (text.length > max ? `…\n${text.slice(text.length - max)}` : text);
const head = (text, max = LISTING_MAX) => (text.length > max ? `${text.slice(0, max)}\n…` : text);
const time = (text) => Date.parse(text) || 0;

/** 人说的话，去掉元数据。规划模式下程序加的 `/plan ` 也去掉。 */
function said(entry) {
  const content = String(entry.content ?? "").replaceAll("\r\n", "\n");
  const start = content.indexOf("<USER_REQUEST>");
  if (start < 0) return content.trim();
  const inner = content.slice(start + "<USER_REQUEST>".length);
  const end = inner.search(/<\/USER_REQUEST>\s*(?:<[A-Z_]+>|$)/);
  const text = (end < 0 ? inner : inner.slice(0, end)).trim();
  return /\n\/plan is a \[Slash Command\]/.test(inner.slice(Math.max(end, 0))) ? text.replace(/^\/plan\s+/, "") : text;
}

/** 换过的模型：`setting `Model Selection` from A to B.`。刚开对话的那次（从 None 换来）不算。 */
function switched(entry) {
  const found = /setting `Model Selection` from (.+?) to (.+?)\. No need/.exec(String(entry.content ?? ""));
  return found && found[1] !== "None" && found[1] !== found[2] ? found[2] : "";
}

/** 一次调用的参数。 */
function argsOf(call, whole) {
  const args = call.args && typeof call.args === "object" ? call.args : {};
  if (whole) return args;
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => {
      try {
        return [key, typeof value === "string" ? JSON.parse(value) : value];
      } catch {
        // 截断了的读不出，照原样
        return [key, value];
      }
    }),
  );
}

/** 参数里头一个有的：同一样东西各个工具叫法不同。 */
function arg(args, ...names) {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return "";
}

const PATHS = ["Path", "AbsolutePath", "TargetFile", "FilePath", "DirectoryPath", "SearchPath", "SearchDirectory"];

const rows = (text) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** 一处改动：两头没变的行当上下文。 */
function hunk(before, after) {
  const [old, now] = [rows(before.replaceAll("\r\n", "\n")), rows(after.replaceAll("\r\n", "\n"))];
  let top = 0;
  while (top < old.length && top < now.length && old[top] === now[top]) top++;
  let end = 0;
  while (end < old.length - top && end < now.length - top && old.at(-1 - end) === now.at(-1 - end)) end++;
  const mark = (sign, list) => list.map((line) => sign + line);
  return [...mark(" ", old.slice(0, top)), ...mark("-", old.slice(top, old.length - end)), ...mark("+", now.slice(top, now.length - end)), ...mark(" ", old.slice(old.length - end))];
}

function edited(path, op, pairs) {
  const hunks = pairs.map(([before, after]) => ({ old_start: 0, new_start: op === "add" ? 1 : 0, lines: hunk(before, after) }));
  const count = (sign) => hunks.reduce((sum, one) => sum + one.lines.filter((line) => line.startsWith(sign)).length, 0);
  return { kind: "edit", files: [{ path, op, hunks, added: count("+"), removed: count("-") }], output: "" };
}

const tool = (kind, name, target, more = {}) => ({ kind: "tool", class: kind, name, target, output: "", ...more });

/** 一次工具调用 → 条目的内容。 */
function toolBody(name, args) {
  const path = arg(args, ...PATHS);
  switch (name) {
    case "run_command":
      return {
        kind: "command",
        command: arg(args, "CommandLine"),
        ...(arg(args, "Cwd") ? { cwd: arg(args, "Cwd") } : {}),
        ...(arg(args, "toolSummary") ? { detail: arg(args, "toolSummary") } : {}),
        output: "",
      };
    case "write_file":
    case "write_to_file": {
      const text = arg(args, "Content", "CodeContent");
      // 请用户过目的那份计划
      if (args.ArtifactMetadata?.RequestFeedback === true) return { kind: "plan", text };
      return edited(path, args.Append === true ? "update" : "add", [["", text]]);
    }
    case "edit_file":
    case "replace_file_content":
      return edited(path, "update", [[arg(args, "Target", "TargetContent"), arg(args, "Replacement", "ReplacementContent")]]);
    case "multi_replace_file_content": {
      const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
      return edited(path, "update", chunks.map((one) => [arg(one ?? {}, "TargetContent"), arg(one ?? {}, "ReplacementContent")]));
    }
    case "delete_file":
      return { kind: "edit", files: [{ path, op: "delete" }], output: "" };
    case "read_file":
    case "view_file": {
      const from = arg(args, "StartLine", "Offset");
      return tool("read", name, path, from ? { detail: `${from}-${arg(args, "EndLine")}` } : {});
    }
    case "list_dir":
    case "list_directory":
      return tool("list", name, path);
    case "find_by_name":
    case "glob":
      return tool("list", name, arg(args, "Pattern", "Query"), { detail: path });
    case "grep_search":
    case "code_search":
      return tool("search", name, arg(args, "Query", "Pattern"), { detail: path });
    case "search_web":
    case "google_search":
      return tool("web", name, arg(args, "query", "Query"));
    case "read_url_content":
      return tool("fetch", name, arg(args, "Url", "url"));
    case "invoke_subagent":
      return tool("agent", name, arg(args, "Role", "TypeName"), { detail: arg(args, "TypeName"), input: arg(args, "Prompt") });
    case "call_mcp_tool":
      return tool("mcp", name, `${arg(args, "ServerName")} · ${arg(args, "ToolName")}`, { input: JSON.stringify(args.Arguments ?? {}, null, 2) });
    case "update_steps": {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      return { kind: "todo", todos: steps.map((one) => ({ text: arg(one ?? {}, "title"), state: TODO[one?.status] ?? "pending" })) };
    }
    case "ask_question": {
      const questions = Array.isArray(args.questions) ? args.questions : [];
      return tool("other", name, questions.map((one) => arg(one ?? {}, "question")).join("\n"));
    }
    case DRAW:
      return tool("other", name, arg(args, "ImageName"), { input: arg(args, "Prompt") });
    // 是哪一条命令由 `PLANNER_RESPONSE` 填
    case MANAGE:
      return tool("other", `${MANAGE}.${arg(args, "Action").toLowerCase()}`, "");
    default:
      return tool("other", name, arg(args, "toolSummary", ...PATHS, "Action"), { input: JSON.stringify(args, null, 2) });
  }
}

/** 一次调用的结果：去掉开头的起止时间，时间另给。 */
function resultOf(entry) {
  const text = String(entry.content ?? "").replaceAll("\r\n", "\n");
  const stamps = /^Created At: (\S+)\n(?:Completed At: (\S+)(?:\n|$))?/.exec(text);
  return {
    text: text.slice(stamps?.[0].length ?? 0).replace(/^Encountered error in step execution: /, ""),
    began: time(stamps?.[1]) || time(entry.created_at),
    ended: time(stamps?.[2]) || time(entry.created_at),
  };
}

/** 命令的结果：`Command exited with code 0.` 下面是输出；转到后台的是任务号和到现在为止的输出。 */
function ran(text) {
  const clean = (from) => tail(text.slice(from).replace(/^\n+/, "").trimEnd());
  const task = /^Tool is running as a background task with task id: (\S+)/.exec(text)?.[1];
  if (task) {
    const from = text.indexOf("\nLog output:\n");
    return { task, output: from < 0 ? "" : clean(from + "\nLog output:\n".length) };
  }
  const found = /^(?:Duration: .*\n)?Command exited with code (-?\d+)\.\s*(?:Command output:\n)?/.exec(text);
  return { ...(found ? { exit: Number(found[1]) } : {}), output: clean(found?.[0].length ?? 0) };
}

/** 附的图：编号里写着第几步、第几张。 */
function pictures(entry) {
  const media = Array.isArray(entry.media) ? entry.media : [];
  return media.flatMap((one, index) => (/^image\//.test(one?.mime_type) ? [{ id: `${entry.step_index}#${index}`, mime: one.mime_type }] : []));
}

/** `created the following subagent` 后面的几段 JSON 里的会话号、记录在哪。 */
function spawned(text) {
  return [...text.matchAll(/"conversationId":\s*"([^"]+)"/g)].map(([, id], index) => ({ id, log: [...text.matchAll(/"logAbsoluteUri":\s*"([^"]+)"/g)][index]?.[1] ?? "" }));
}

/** 子代理做的几步，从它自己的记录里取。 */
function steps(log, turn) {
  let file;
  try {
    file = fileURLToPath(log);
  } catch {
    return null;
  }
  const calls = peek(file, 512 * 1024).flatMap((entry) =>
    (entry.tool_calls ?? []).filter((call) => call.name !== "send_message").map((call, index) => {
      const { output, input, text, todos, ...body } = toolBody(call.name, argsOf(call, "response_id" in entry));
      const files = body.files?.map(({ hunks, ...one }) => one);
      const at = time(entry.created_at);
      return { id: `${entry.step_index}.${index}`, turn, at, end: at, status: "done", ...body, ...(files ? { files } : {}), ...(todos ? { todos } : {}), ...(text ? { text: "" } : {}) };
    }),
  );
  return calls.length > 0 ? { total: calls.length, steps: calls.slice(-20) } : null;
}

/** 子代理生成的图（模型派专门的一个去画，图记在它自己的记录里）：编号前面写着是哪个子代理的。 */
function drawn(id, log) {
  let file;
  try {
    file = fileURLToPath(log);
  } catch {
    return [];
  }
  const entries = peek(file, 512 * 1024);
  const asked = new Set(entries.flatMap((entry) => (entry.tool_calls ?? []).flatMap((call, index) => (call.name === DRAW ? [entry.step_index + 1 + index] : []))));
  return entries.flatMap((entry) => (entry.type === "GENERIC" && asked.has(entry.step_index) ? pictures(entry) : [])).map((one) => ({ ...one, id: `${id}/${one.id}` }));
}

/** 出错的原话 → 归哪一类、这一轮怎么停的。 */
function blame(text) {
  if (/quota|limit reached|usage limit|out of credits/i.test(text)) return { fail: "limit", stop: "limit" };
  if (/sign in|not logged in|unauthenticated|\b401\b/i.test(text)) return { fail: "auth", stop: "auth" };
  if (/overloaded|no capacity|\b503\b|unavailable/i.test(text)) return { fail: "overloaded", stop: "error" };
  if (/rate.?limit|too many requests|\b429\b/i.test(text)) return { fail: "rate_limited", stop: "error" };
  if (/\b5\d\d\b|internal error|bad gateway/i.test(text)) return { fail: "server", stop: "error" };
  if (/connection|network|dial tcp|no such host|timed? ?out|proxy/i.test(text)) return { fail: "network", stop: "error" };
  if (/context (window|length)|too many tokens/i.test(text)) return { fail: "context_full", stop: "error" };
  return { fail: "other", stop: "error" };
}

/** 从头读一份记录的，见 jsonl.js 的 `Book`。 */
function reader(items) {
  // 结果在第几步 → 它是哪一条的；还没等到结果的几条
  const calls = new Map();
  const waiting = new Set();
  // 还没回话的子代理 → 是哪一条派出去的、记录在哪
  const agents = new Map();
  // 转到过后台的命令：任务号 → 是哪一条；停后台命令的调用：结果在第几步 → 停哪个
  const tasks = new Map();
  const kills = new Map();
  // 出错了，还没接着说：是哪几条、这一轮会算怎么停的
  let failing = null;
  let last = -1;
  // 这一行和上一行之间空着步号
  let skipped = false;
  let turn = 0;
  let began = 0;
  let latest = 0;
  // 这一轮头一句话，模型还没说过什么
  let fresh = "";

  const tell = (more) => {
    items.info = { turn: 0, ...items.info, ...more };
  };
  tell({});

  const put = (id, at, more) => items.put({ id: String(id), turn, at, end: at, status: "done", ...more });

  const start = (at) => {
    turn += 1;
    [began, latest] = [at, at];
    items.open = true;
    tell({ turn });
  };

  const close = (at, stop) => {
    if (!items.open) return;
    const end = Math.max(at, latest);
    // 停下的这一轮里没等到结果的调用
    for (const id of waiting) items.put({ ...items.get(id), end, status: stop === "done" ? "done" : "stopped" });
    waiting.clear();
    // 派出去的子代理还在跑（画面上看得到）：回话来了再写进去
    for (const { item } of agents.values()) if (items.get(item).status === "running") items.put({ ...items.get(item), end, status: stop === "done" ? "done" : "stopped" });
    // 模型说完是几时没有写（`created_at` 是开始说的时候）：只问答了一句的是 0
    put(`t${turn}`, end, { kind: "turn", ms: end - began, stop });
    items.open = false;
    failing = null;
  };

  /** `name` 说的是哪一条后台命令：可能没写前面的会话号。 */
  const taskOf = (name) => name && [...tasks.keys()].find((task) => task === name || task.endsWith(`/${name}`));

  /** 后台的命令停掉了。已经跑完的不算。 */
  const halted = (task, at) => {
    const item = items.get(tasks.get(task));
    if (item?.background && item.status === "done" && item.exit === undefined) items.put({ ...item, status: "stopped", end: at });
  };

  /** 那几条出错的收走。 */
  const hush = (ids) => {
    for (const id of ids) items.put({ ...items.get(id), kind: "notice", text: "" });
  };

  const kinds = {
    USER_INPUT(entry, at) {
      const id = entry.step_index;
      const text = said(entry);
      const images = pictures(entry);
      if (text === "" && images.length === 0) return;
      // 上一轮没写完就说了下一句：空着一个步号的是出错了，没空的是模型正说着时被打断的
      const broke = failing?.stop;
      if (items.open && skipped && !broke) put(`e${turn}`, latest, { kind: "error", text: "本轮出错，记录中没有原因", text_en: "This turn failed. The record does not say why", fail: "other" });
      close(latest, broke ?? (skipped ? "error" : "interrupted"));
      const model = switched(entry);
      if (model) put(`${id}.m`, at, { kind: "notice", text: `模型已切换为 ${model}`, text_en: `Switched the model to ${model}` });
      start(at);
      fresh = text;
      put(id, at, { kind: "user", text, ...(images.length > 0 ? { images } : {}) });
    },

    PLANNER_RESPONSE(entry, at) {
      // 一轮结束以后模型又接着说：被子代理、后台命令叫醒的
      if (!items.open) start(at);
      // 出过错、自己重试成了：那几条不写了
      if (failing && entry.status !== "ERROR") {
        hush(failing.ids);
        failing = null;
      }
      const id = entry.step_index;
      const { model, effort } = split(String(entry.model ?? ""));
      const used = (Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0);
      tell({ ...(model ? { model, effort } : {}), ...(used > 0 ? { context: { used, max: 0 } } : {}) });
      fresh = "";
      latest = Math.max(latest, at);
      // 写的是英文的摘要，和对话不是一种语言
      if (entry.thinking?.trim()) put(`${id}.r`, at, { kind: "reasoning", text: entry.thinking, folded: true });
      if (entry.content?.trim()) put(id, at, { kind: "assistant", text: entry.content });
      const made = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      made.forEach((call, index) => {
        const name = `${id}.${index}`;
        const args = argsOf(call, "response_id" in entry);
        const body = toolBody(String(call.name ?? ""), args);
        if (call.name === MANAGE) {
          const { command = "", detail } = items.get(tasks.get(taskOf(arg(args, "TaskId")))) ?? {};
          body.target = (detail?.trim() || command).split("\n")[0];
          if (args.Action === "kill") kills.set(id + 1 + index, arg(args, "TaskId"));
        }
        items.put({ id: name, turn, at, status: "running", ...body });
        calls.set(id + 1 + index, name);
        waiting.add(name);
      });
      if (entry.status === "CANCELED" || entry.status === "INTERRUPTED") close(at, "interrupted");
      else if (entry.status === "ERROR") failed(entry, at);
      else if (made.length === 0) close(at, "done");
    },

    GENERIC(entry) {
      const id = calls.get(entry.step_index);
      if (id === undefined) return;
      waiting.delete(id);
      const { text, began: from, ended } = resultOf(entry);
      latest = Math.max(latest, ended);
      const item = { ...items.get(id), at: from, end: ended, status: "done" };
      const declined = entry.status === "ERROR" && /\buser denied permission\b/.test(String(entry.error ?? text));
      if (declined) item.status = "declined";
      // `INVALID`：参数不对，没有做
      else if (entry.status === "ERROR" || entry.status === "INVALID") item.status = "failed";
      else if (entry.status === "CANCELED" || entry.status === "INTERRUPTED") item.status = "stopped";
      const broke = item.status === "failed";
      if (item.status === "done") halted(taskOf(kills.get(entry.step_index)), ended);
      if (item.kind === "command") {
        const { task, exit = entry.exit_code, output } = ran(text);
        if (task) {
          tasks.set(task, id);
          item.background = true;
        } else if (exit !== undefined) Object.assign(item, { exit, ...(exit === 0 ? {} : { status: "failed" }) });
        if (item.status !== "declined" && item.status !== "stopped") item.output = output;
      } else if (item.kind === "edit") {
        if (broke) item.output = text;
        // `Made 1 replacement in … starting at line 3 (+1/-1 lines).`
        const line = Number(/starting at line (\d+)/.exec(text)?.[1]);
        const [file] = item.files;
        if (line && file.hunks?.length === 1) item.files = [{ ...file, hunks: [{ ...file.hunks[0], old_start: line, new_start: line }] }];
        if (/^(Overwrote|Updated|Appended)/.test(text) && file.op === "add") item.files = [{ ...file, op: "update" }];
      } else if (item.kind === "tool") {
        const images = pictures(entry);
        if (images.length > 0) item.images = images;
        const born = item.class === "agent" && !broke ? spawned(text) : [];
        for (const one of born) agents.set(one.id, { item: id, log: one.log });
        // 派出去了：它答的话随后才来
        if (born.length > 0) [item.status, item.end] = ["running", undefined];
        else if (item.status !== "declined" && item.status !== "stopped") item.output = ["read", "list", "search"].includes(item.class) ? head(text) : tail(text);
      }
      items.put(item);
      if (declined || item.status === "stopped") close(ended, "interrupted");
    },

    SYSTEM_MESSAGE(entry, at) {
      const text = String(entry.content ?? "");
      const found = /\[Message\] timestamp=(\S+) sender=(\S+) priority=\S+ content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(text);
      const agent = agents.get(found?.[2]);
      if (items.open) latest = Math.max(latest, at);
      if (agent) {
        agents.delete(found[2]);
        const item = items.get(agent.item);
        const more = [...agents.values()].some((one) => one.item === agent.item);
        const sub = steps(agent.log, turn);
        const images = [...(item.images ?? []), ...drawn(found[2], agent.log)];
        items.put({ ...item, output: tail([item.output, found[3]].filter(Boolean).join("\n\n")), ...(sub ? { sub } : {}), ...(images.length > 0 ? { images } : {}), ...(more ? {} : { status: "done", end: at }) });
        return;
      }
      const said = (found?.[3] ?? text.replace(/<\/?SYSTEM_MESSAGE>/g, "")).replaceAll("\r\n", "\n").trim();
      // 程序告诉模型的：恢复对话时，原来在跑的都停了（子代理有的会自己接着跑）；闲了很久还有在跑的，也说一声
      if (said.startsWith("[Notice]")) {
        const [all, both] = /^\[Notice\] All your (subagents and )?background tasks have been stopped\b/.exec(said) ?? [];
        if (all) for (const task of tasks.keys()) halted(task, at);
        if (both) {
          for (const one of agents.values()) items.put({ ...items.get(one.item), status: "stopped", end: at });
          agents.clear();
        }
        return;
      }
      // 人停掉的子代理，说下一句时才写
      const dropped = /^Subagent "([^"]+)" has been explicitly cancell?ed\b/.exec(said)?.[1];
      if (dropped) {
        const one = agents.get(dropped);
        agents.delete(dropped);
        if (one && ![...agents.values()].some((other) => other.item === one.item)) items.put({ ...items.get(one.item), status: "stopped", end: at });
        return;
      }
      if (!items.open) start(at);
      // 后台的命令跑完了、停掉了：结果写回那一条
      const [, task, how, result] = /^Task id "([^"]+)" ([^\n]*)\n?([\s\S]*)$/.exec(said) ?? [];
      const item = items.get(tasks.get(task));
      if (!item) return put(entry.step_index, at, { kind: "notice", text: head(said, 2000) });
      const { exit, output } = ran(result);
      const over = how.startsWith("finished");
      items.put({ ...item, end: time(found[1]) || at, status: !over ? "stopped" : exit === 0 ? "done" : "failed", ...(exit === undefined ? {} : { exit }), output });
      if (!over) return;
      put(entry.step_index, at, { kind: "notice", text: `后台命令已结束：${item.command}`, text_en: `Background command finished: ${item.command}` });
    },

    CHECKPOINT(entry, at) {
      latest = Math.max(latest, at);
      put(entry.step_index, at, { kind: "notice", text: "对话已压缩", text_en: "Conversation compacted" });
      // 自己敲的 /compact：压缩完就停下。干活时自动压缩的接着干
      if (/^\/compact\b/.test(fresh)) close(at, "done");
    },

    ERROR_MESSAGE: (entry, at) => failed(entry, at),
  };

  /** 出错了。多半自己重试，这一轮先不算完：停下了、说了下一句才算。接连几次的只留最后一次。 */
  function failed(entry, at) {
    const text = String(entry.error || resultOf(entry).text).trim();
    const { fail, stop } = blame(text);
    if (!items.open) start(at);
    latest = Math.max(latest, at);
    const id = `${entry.step_index}.e`;
    hush(failing?.ids ?? []);
    put(id, at, { kind: "error", text, fail });
    failing = { ids: [...(failing?.ids ?? []), id], stop };
  }

  return {
    // 回退过的，一步只留最后写的那份：后面的步号不比它大的都不算数了
    pick(entries) {
      const kept = [];
      for (const entry of entries) {
        while (kept.length > 0 && kept.at(-1).step_index >= entry.step_index) kept.pop();
        kept.push(entry);
      }
      return kept;
    },

    add(entry) {
      if (entry.step_index <= last) return false;
      skipped = entry.step_index > last + 1;
      last = entry.step_index;
      if (Object.hasOwn(kinds, entry.type)) kinds[entry.type](entry, time(entry.created_at));
      return true;
    },

    end(stopped) {
      if (stopped && failing) close(latest, failing.stop);
    },
  };
}

/** 一份记录的头一句话。子代理的记录开头不是人说的话，是 null。 */
function first(file) {
  const [entry] = peek(file, 256 * 1024);
  if (entry?.type !== "USER_INPUT") return null;
  return said(entry).split("\n")[0].slice(0, 80) || "图片";
}

module.exports = { argsOf, blame, first, reader, said, toolBody };
