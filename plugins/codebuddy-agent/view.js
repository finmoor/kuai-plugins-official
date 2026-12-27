// 认画面：一屏字 → 现在是哪种界面。纯函数，样本在 samples/ 里。
//
// CodeBuddy Code 的界面（2.191.3）从下往上：状态行（`模型 思考深度 · ← for agents · ? for shortcuts`，右边
// 是权限模式）、横线、输入框（`> ` 开头，敲了 `!` 运行命令时是 `! `）、横线；干活时输入框上面有转圈的一行（`✶ Waking… (3s · …)`）。
// 要人确认时输入框换成一个方框：`Confirm`、要做的事、`Are you sure you want to do this?`、编了号的选项。
// 向人提问（AskUserQuestion）时换成一排短标题、问的话、选项；多选的指着哪一项只有颜色分得出（清单里写了 `colors`）。
// 选模型（`/model`）、思考深度（`/effort`）这些面板也把输入框换掉，最底下一行写着按键。
"use strict";

const crypto = require("node:crypto");

/** 转圈那行括号里的一段时长（`39s`、`1h 2m 3s`、`1d 4h 2m`）是多少秒，没写是 undefined。 */
function secondsOf(text) {
  const span = text.split("·").map((part) => part.trim()).find((part) => /^(\d+[dhms] ?)+$/.test(part));
  const unit = { d: 86400, h: 3600, m: 60, s: 1 };
  return span && [...span.matchAll(/(\d+)([dhms])/g)].reduce((sum, [, count, name]) => sum + Number(count) * unit[name], 0);
}

const RULE = /^─{20,}$/;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultracode"];
// 状态行右边的权限模式 → 统一的五个
const MODES = [
  [/bypass permissions on/, "full"],
  [/accept edits on/, "edits"],
  [/auto mode on/, "auto"],
  [/plan mode on/, "plan"],
];
// 程序把贴进去的长文字折成的记号：`[Pasted text #1: 30 lines]`
const FOLDED = /\[Pasted text #\d+: (\d+) lines\]/;
// 转圈的那一行：顶格一个符号、英文的动词、`…`，后面可以带一句说明（断线了：`waiting for network…`）、括号里的计时。
// 刚画出来、窗口窄时括号里的画到一半，末尾是 `…`
const SPINNER = /^[✶✷✸✹✺] ([A-Za-z][A-Za-z -]{0,40})…(?: ([^(]*…))?(?: \((.*?)(?:\)|…))?$/;
// 面板最底下的按键提示
const KEYS = /\besc to (exit|cancel|close)\b|\benter to (apply|confirm|select)\b/i;
const BANNER = /CodeBuddy Code v\d/;
// 方框最多看这么多行
const BOX_ROWS = 40;
// 输入框最高到窗口的行数减去这么多，再长的只画末尾那一截
const AROUND = 5;
/** 确认框的标题说的是要批准什么 */
const ABOUT = { "Bash command": "command", "PowerShell command": "command", "Edit file": "edit", "Create file": "edit", "Overwrite file": "edit", "Fetch": "web" };
/** 问话里写着的文件：对比长了，框的上半截滚出屏幕，只有这里还看得见 */
const FILES = [
  [/^Do you want to create (.+)\?$/, "Create file"],
  [/^Do you want to overwrite (.+)\?$/, "Overwrite file"],
  [/^Do you want to make th(?:is|ese) edits? to (.+)\?$/, "Edit file"],
];
/** 问话里带的提醒：`Do you want to proceed(High risk operation detected - …)?` */
const WARNING = /^Do you want to proceed ?\((.+)\)\?$/;
/** 确认计划的标题；计划还没读出来时写的 */
const PLAN = "Ready to code?";
const LOADING = "Loading plan...";
/** 命令的说明是灰的 */
const GRAY = "38;2;184;191;197";
/** 命令画到三行、这么多个字为止，后面还有也不写 */
const COMMAND_ROWS = 3;
const COMMAND_CHARS = 200;

function mark(parts) {
  return crypto.createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/** 第 `top` 行以上都不依据（对话在往上滚）。 */
function above(top) {
  return top > 0 ? [[0, top - 1]] : [];
}

// 排着的话列在转圈的那一行和输入框之间：这一行，再是 ` ↳ 句子`（最多三句，后面 ` +5 more`）
const QUEUED = /^ Messages to be submitted\b/;
// 正在运行的命令能转到后台：排着的话跟着就交
const MOVABLE = /\bctrl\+b to background\b|^[✶✷✸✹✺] .*\brunning (?:Bash|PowerShell)\b/;

/**
 * 有话排着时，从哪一行起、按什么键马上交出去；没有的是 null。在跑命令的按 Ctrl+B 转到后台，别的按两下 Esc 停下
 * （第一下只问「再按一次停止」）。`top` 是输入框上面那条横线。
 */
function queue(rows, top) {
  let head = top - 1;
  while (head >= Math.max(0, top - BOX_ROWS) && !QUEUED.test(rows[head])) head--;
  if (head < 0 || !QUEUED.test(rows[head])) return null;
  const movable = rows.slice(Math.max(0, head - 8), head).some((text) => MOVABLE.test(text));
  return { head, push: movable ? "ctrl+b" : "esc esc" };
}

/** 状态行：`deepseek-v4.1-flash high · ← for agents · ? for shortcuts        ⏵⏵ accept edits on (…)`。 */
function status(text) {
  const [name, level] = text.trim().split(" · ")[0].split(/\s{2,}/)[0].split(" ");
  if (!name || !/^[\w.:/-]+$/.test(name) || !/[a-z]/i.test(name)) return {};
  const mode = MODES.find(([pattern]) => pattern.test(text))?.[1] ?? "supervised";
  return { model: name, ...(EFFORTS.includes(level) ? { effort: level } : {}), mode };
}

/**
 * 要人确认：屏幕最底下是编了号的选项（`> 1. Yes`、`  2. …`），上面一行问话，再上面是要做的事。两种画法：
 * 画在方框里的（`Confirm`、工具名、参数），和两条横线之间的（`Bash command`、命令、说明）。
 */
function confirm(screen, rows, end) {
  const boxed = /^╰─+╯?$/.test(rows[end - 1]);
  if (boxed) {
    rows = mended(rows.slice(0, end));
    end = rows.length;
  }
  const last = boxed ? end - 2 : end - 1;
  // 一行放得下多少格：框里的左右各去掉一条线、一个空格
  const room = boxed ? rows[end - 1].length - 4 : screen.cols - 1;
  // 框里的去掉两边的竖线；不带框的每行前面多一个空格
  const inner = (text) => (boxed ? text.replace(/^│ ?/, "").replace(/\s*│$/, "") : text.replace(/^ /, ""));
  const within = (row) => row >= 0 && (!boxed || rows[row].startsWith("│"));
  let row = last;
  while (within(row) && inner(rows[row]).trim() === "") row--;
  const options = [];
  const more = [];
  for (; within(row); row--) {
    const found = /^(>| ) (\d)\. (.+)$/.exec(inner(rows[row]));
    if (!found) {
      // 窗口窄了，选项折下来的
      if (inner(rows[row]).trim() === "" || more.length > 2) break;
      more.unshift(inner(rows[row]));
      continue;
    }
    // 编号占的几格也算在头一行里
    options.unshift({ pointed: found[1] === ">", key: found[2], label: joined([inner(rows[row]), ...more.splice(0)], room).replace(/^(> )?\d\. /, "") });
  }
  if (more.length > 0) return null;
  if (options.length < 2 || options.filter((option) => option.pointed).length !== 1) return null;
  while (within(row) && inner(rows[row]).trim() === "") row--;
  if (!within(row)) return null;
  const asked = [];
  for (; within(row) && inner(rows[row]).trim() !== "" && !RULE.test(rows[row]); row--) asked.unshift(inner(rows[row]));
  const question = joined(asked, room);
  // 问话上面：要做的事，到框的上边（带框的）或再上面一条横线（不带框的）为止
  const floor = Math.max(0, row - BOX_ROWS);
  const subject = [];
  let top = -1;
  if (boxed) {
    for (; row >= floor; row--) {
      if (/^╭─+╮?$/.test(rows[row])) {
        top = row;
        break;
      }
      if (!rows[row].startsWith("│")) break;
      subject.unshift({ text: inner(rows[row]).trimEnd(), style: "" });
    }
  } else {
    while (row >= floor && rows[row].trim() === "") row--;
    if (row < floor || !RULE.test(rows[row])) return null;
    for (row--; row >= floor; row--) {
      if (RULE.test(rows[row])) {
        top = row;
        break;
      }
      subject.unshift({ text: inner(rows[row]).trimEnd(), style: screen.lines[row].style ?? "" });
    }
  }
  const lines = subject.filter(({ text }) => text.trim() !== "");
  if (lines[0]?.text.trim() === "Confirm") lines.shift();
  const said = lines[0]?.text.trim() === PLAN ? planned(lines) : about(lines, question, top >= 0);
  // 选项后面括号里写的是快捷键
  for (const option of options) option.label = option.label.replace(SHORTCUT, " ").trim();
  const choices = [];
  for (const { label, ...option } of options) {
    const lower = label.toLowerCase();
    let kind = "other";
    if (/^yes\b.*(session|don't ask again)/.test(lower)) kind = "session";
    // 只有头一个「Yes」是批准这一次，再来的照它的原话显示
    else if (lower.startsWith("yes")) kind = choices.some((choice) => choice.kind === "allow") ? "other" : "allow";
    else if (lower.startsWith("no")) kind = "deny";
    const same = choices.filter((choice) => choice.kind === kind).length;
    choices.push({
      id: same === 0 ? kind : `${kind}${same + 1}`,
      kind,
      label,
      key: option.key,
      ...(option.pointed ? { selected: true } : {}),
      ...(kind === "session" ? { scope: label } : {}),
    });
  }
  return {
    noise: above(top >= 0 ? top : Math.max(row, 0)),
    screen: "ask",
    busy: "no",
    can_send: false,
    draft: { state: "unknown" },
    ask: {
      state: said ? "present" : "unknown",
      // 窗口宽窄变了，折在哪里也变：空白、框线不算
      ...(said ? { mark: mark([question, lines.map(({ text }) => text).join(""), "\u0001", ...options.map(({ label }) => label)].map(flat)) } : {}),
      kind: "approve",
      title: question,
      detail: "",
      complete: Boolean(said),
      ...said,
      choices,
    },
  };
}

/** 框里有一行太长，伸到了框外面，被终端折成两截：后一截没有框线，接回去。 */
function mended(rows) {
  const box = [];
  let rest = "";
  let row = rows.length - 1;
  for (; row >= 0; row--) {
    if (/^[│╰]/.test(rows[row])) {
      box.unshift(rows[row] + rest);
      rest = "";
    } else if (row > 0 && /^│.*[^│]$/.test(rows[row - 1])) {
      rest = rows[row];
    } else {
      break;
    }
  }
  return [...rows.slice(0, row + 1), ...box];
}

/** 选项后面括号里的快捷键。窗口窄了它自己折成几截，夹在选项的字中间 */
const SHORTCUT = new RegExp(["shift+tab", "escape", "esc"].map((key) => `\\s*\\(\\s*${[...key].map((char) => char.replace("+", "\\+")).join("\\s*")}\\s*\\)\\s*`).join("|"), "i");

const flat = (text) => text.replace(/[\s│╭╰╮╯─]/g, "");

/**
 * 要批准的是什么，都读不出是 null。命令：`body` 是命令，说明另放。改文件：`detail` 是文件，`body` 是对比，外面的方框去掉。
 * `whole` 是框的上边也在屏幕上。
 */
function about(lines, question, whole) {
  const file = FILES.map(([pattern, title]) => [pattern.exec(question)?.[1], title]).find(([name]) => name);
  if (!whole && !file) return null;
  const title = whole ? (lines.shift()?.text.trim() ?? question) : file[1];
  // 子代理的，标题后面写着是谁：`Bash command · @general-purpose`
  const [, tool, who] = /^(.+?)(?: · (@.+))?$/.exec(title);
  const kind = ABOUT[tool];
  const noted = (text) => [text, who, WARNING.exec(question)?.[1]].filter(Boolean).join(" · ");
  if (kind === "edit") {
    // 框里第一行是文件，空一行，再是内容
    const inside = lines.map(({ text }) => text.trim()).filter((text) => !/^[╭╰]─/.test(text));
    const body = inside.map((text) => text.replace(/^│ ?/, "").replace(/\s*│$/, ""));
    const name = whole ? (body.shift() ?? "") : file[0];
    while (body.length > 0 && body[0] === "") body.shift();
    while (body.length > 0 && body[body.length - 1] === "") body.pop();
    return { title, detail: name, body: whole ? body : ["…", ...body], about: kind, ...(whole ? {} : { guess: true }) };
  }
  const texts = lines.map(({ text }) => text.trim());
  if (kind === "command") {
    let end = lines.length;
    while (end > 1 && lines[end - 1].style === GRAY) end--;
    const command = texts.slice(0, end);
    const cut = command.length >= COMMAND_ROWS || flat(command.join("")).length >= COMMAND_CHARS;
    return { title: tool, detail: noted(joined(texts.slice(end))), body: cut ? [...command, "…"] : command, about: kind };
  }
  // MCP 的工具：`fake - Delete rows("table": "users", …) (MCP)`，下面是说明
  const mcp = tool === "Tool use" && /^(.+?) - (.+?)\((|".*)\) \(MCP\) ?(.*)$/.exec(joined(texts));
  if (mcp) return { title: `mcp__${mcp[1]}__${mcp[2]}`, detail: noted(mcp[4]), body: params(mcp[3]), about: "tool" };
  return { title, detail: texts.length > 0 ? texts.join("\n") : question, ...(texts.length > 0 ? { body: texts } : {}), ...(kind ? { about: kind } : {}) };
}

/** 括号里的参数：一行一个，读不出的照原样。 */
function params(text) {
  if (text === "") return [];
  try {
    return Object.entries(JSON.parse(`{${text}}`)).map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  } catch {
    return [text];
  }
}

/** 确认计划。长的框里只写一行：`挪表 · 共 45 行，完整内容见上方（可滚动回看）`，全文在计划文件里。 */
function planned(lines) {
  const texts = lines.slice(1).map(({ text }) => text.trim());
  if (texts.length === 0 || texts[0] === LOADING) return null;
  const brief = texts.length === 1 && lines[1].style === GRAY && /^(.+) · \D*\d+\D/.exec(texts[0]);
  return { kind: "plan", title: PLAN, detail: "", body: brief ? [brief[1]] : texts, complete: !brief };
}

const HINT = "Enter to select";
const OWN = "Type something";
const ARROWS = { prev: "up", next: "down", confirm: "enter", toggle: "enter" };
const CANCEL = { id: "cancel", kind: "cancel", label: "", key: "esc" };

const WIDE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

/**
 * 折开的几行接回一段：中文之间直接接，别的隔一个空格。一行放得下 `room` 格：写满了、下一行又不是空格开头的，是一个
 * 太长的词（路径）从中间断开，也直接接。
 */
function joined(parts, room = Infinity) {
  let all = "";
  let full = false;
  for (const part of parts) {
    const text = part.trim();
    if (text === "") continue;
    const wide = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]$/.test(all) && /^[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(text);
    all += (all === "" || wide || (full && !part.startsWith(" ")) ? "" : " ") + text;
    full = part.trimEnd().length + (part.match(WIDE)?.length ?? 0) >= room;
  }
  return all;
}

/**
 * 向人提问：
 *
 *     ←  ☐ 数据库   ☐ 检查   ✔ Submit  →      （一题一页，答完的是 ☒）
 *
 *     跑哪些检查？
 *
 *     ☐ 1. 格式                               （多选的；单选的是 `❯ 1. …`、`  2. …`）
 *          只看写法
 *     ☐ 2. Type something                     （最后一个编号的：指着它打字，自己写）
 *       Submit                                （还有下一题的是 Next；单选的选了就翻页，用不着它）
 *
 *       Chat about this
 *
 *     Enter to select · ↑/↓ to navigate · Esc to cancel
 *
 * 最后一页列着各题的回答，问交不交。
 */
function question(screen, rows, end) {
  // 按键提示窄了会折开
  let foot = end - 1;
  while (foot > Math.max(0, end - 4) && !rows[foot].startsWith(HINT)) foot--;
  if (!rows[foot].startsWith(HINT)) return null;
  let top = -1;
  for (let row = foot - 1; row >= Math.max(0, foot - 1 - BOX_ROWS); row--) {
    if (RULE.test(rows[row])) {
      top = row;
      break;
    }
  }
  // 标题那一行窄了会折开
  let row = top + 1;
  if (top < 0 || !/^\s*← /.test(rows[row])) return null;
  while (row < foot && !/→\s*$/.test(rows[row])) row++;
  if (row >= foot) return null;
  const tabs = joined(rows.slice(top + 1, row + 1));
  const names = [...tabs.matchAll(/([☐☒]) (.+?)(?=\s+(?:[☐☒✔] |→))/g)].map((found) => found[2].trim());
  const body = [];
  for (let at = row + 1; at < foot; at++) body.push({ text: rows[at], style: screen.lines[at].style ?? "" });
  const first = body.findIndex(({ text }) => /^(?:[❯ ]|[☐☒]) 1\. /.test(text));
  if (first < 0) return null;
  const said = body.slice(0, first).map(({ text }) => text);
  const shown = { noise: above(top), screen: "ask", busy: "no", can_send: false, draft: { state: "unknown" } };

  // 一项从编号那一行起：折下来的名字顶格，说明缩在后面
  const picks = [];
  let submit = null;
  for (const { text, style } of body.slice(first)) {
    if (text.trim() === "") continue;
    const found = /^([❯ ☐☒]) (\d+)\.(?: (.*))?$/.exec(text);
    const button = /^([❯ ]) (Submit|Next|Chat about this)$/.exec(text);
    if (found) picks.push({ mark: found[1], style, label: [found[3] ?? ""], hint: [] });
    else if (button) submit ??= button[2] === "Chat about this" ? null : { selected: button[1] === "❯" };
    else if (submit || picks.length === 0) return null;
    else picks[picks.length - 1][/^ {5}/.test(text) ? "hint" : "label"].push(text);
  }
  const many = picks.every((pick) => /[☐☒]/.test(pick.mark));
  const pointed = (pick) => (many ? pick.style !== "" : pick.mark === "❯");

  if (said.some((text) => text.trim() === "Review your answers")) {
    const answers = said.map((text) => text.trim()).filter((text) => !["", "Review your answers", "Ready to submit your answers?"].includes(text));
    // 没答全的由人决定交不交
    const all = !answers.some((text) => text.startsWith("⚠"));
    return {
      ...shown,
      ask: {
        state: "present",
        mark: mark(["submit", ...answers]),
        kind: "menu",
        title: "Submit answers?",
        detail: answers.join("\n"),
        complete: true,
        choices: picks.map((pick, at) => ({
          id: `o${at + 1}`,
          kind: at === 0 && all ? "submit" : "other",
          label: joined(pick.label),
          ...(pointed(pick) ? { selected: true } : {}),
        })),
        nav: ARROWS,
      },
    };
  }

  const title = joined(said);
  const own = picks.pop();
  if (title === "" || !own || picks.length === 0 || (many && !submit)) return null;
  const choices = picks.map((pick, at) => ({
    id: `o${at + 1}`,
    kind: "other",
    label: joined(pick.label),
    ...(pick.hint.length > 0 ? { hint: joined(pick.hint) } : {}),
    ...(pointed(pick) ? { selected: true } : {}),
    ...(pick.mark === "☒" ? { checked: true } : {}),
  }));
  // 几题的，现在是哪一页只有底色分得出，不猜
  const header = names.length === 1 ? names[0] : "";
  return {
    ...shown,
    ask: {
      state: "present",
      mark: mark(["question", header, title, ...choices.map((choice) => choice.label)]),
      kind: "question",
      title,
      detail: header,
      complete: true,
      choices: [
        ...choices,
        { id: "text", kind: "text", label: joined(own.label) === OWN ? "" : joined(own.label), ...(pointed(own) ? { selected: true } : {}) },
        ...(many ? [{ id: "submit", kind: "submit", label: "", ...(submit.selected ? { selected: true } : {}) }] : []),
        CANCEL,
      ],
      nav: ARROWS,
    },
  };
}

/** 选模型的面板里的一行：`❯ deepseek-v4.1-flash  ✔    0.11x    ← High →         1M`。 */
function modelRow(text) {
  const found = /^ ([❯↑↓ ]) (\S+)\s+(✔\s+)?\d+(?:\.\d+)?x\s/.exec(text);
  if (!found) return null;
  return { id: found[2], label: found[2], ...(found[1] === "❯" ? { pointed: true } : {}), ...(found[3] ? { current: true } : {}) };
}

/**
 * 选模型的面板里指着的那一行能左右调思考深度（`← High →`）：出成一排档位、指着现在这一档。这个模型有哪几档
 * 屏幕上看不出，照从低到高全列上；kuaid 照位置挪，挪不到的就是没有。没有箭头的（`High`）调不了，只有这一档。
 */
function effortOf(rows) {
  const [, some, only] = /^ ❯ .*?\dx\s+(?:← (\w+) →|(\w+))/.exec(rows.find((text) => text.startsWith(" ❯ ")) ?? "") ?? [];
  const now = (some ?? only ?? "").toLowerCase();
  if (!EFFORTS.includes(now)) return null;
  const options = (some ? EFFORTS : [now]).map((id) => ({ id, label: id, ...(id === now ? { pointed: true } : {}) }));
  return { id: "effort", options, prev: "left", next: "right", apply: "enter" };
}

/** 换模型、思考深度的面板：kuaid 替人换的时候照它挪。 */
function panel(rows, top, hintRow) {
  const inside = rows.slice(top, hintRow);
  if (inside.some((text) => /^ Select Model\s+Global\s+Session/.test(text))) {
    // 分两页：全局（以后的会话都用）、本会话。先切到本会话那一页
    if (inside.some((text) => /for all future sessions/.test(text))) {
      return { id: "model-scope", options: [{ id: "global", label: "Global", pointed: true }, { id: "session", label: "Session" }], prev: "tab", next: "tab", apply: "tab" };
    }
    if (!inside.some((text) => /for this session only/.test(text))) return null;
    const options = inside.map(modelRow).filter(Boolean);
    if (options.length < 2 || options.filter((option) => option.pointed).length !== 1) return null;
    const effort = effortOf(inside);
    return { id: "model", options, prev: "up", next: "down", apply: "enter", ...(effort ? { also: [effort] } : {}) };
  }
  return null;
}

/**
 * 候选（命令、文件）从哪一行开始：对话还短、窗口下面空着时，它列在状态行下面，不在输入框上面。没有的是 `end`。
 */
function menuTop(rows, end) {
  let row = end;
  while (row > 0 && /^ [❯ ] /.test(rows[row - 1])) row--;
  return rows.slice(row, end).some((text) => /^ ❯ [/@]/.test(text)) ? row : end;
}

/** 后台有子代理在跑：状态行下面列着它们，头一行是 `  ● main`。给那一行；没列着的是 `end`。 */
function teamTop(rows, end) {
  let row = end - 1;
  while (row > 0 && /^\s/.test(rows[row]) && !/^ {1,2}\S main\b/.test(rows[row])) row--;
  return /^ {1,2}\S main\b/.test(rows[row]) ? row : end;
}

function view(screen) {
  const rows = screen.lines.map((line) => line.text.trimEnd());
  const unknown = { screen: "unknown", busy: "unknown", can_send: false };
  let end = rows.length;
  while (end > 0 && rows[end - 1].trim() === "") end--;
  if (end === 0) return { ...unknown, screen: "starting" };

  const asked = confirm(screen, rows, end) ?? question(screen, rows, end);
  if (asked) return asked;

  // 输入框：下面那条横线以下只有状态行（和一行临时的提示），上面那条横线的下一行以 `>`、`!` 开头
  let bottom = -1;
  const listed = menuTop(rows, end);
  const foot = teamTop(rows, listed);
  for (let row = foot - 1; row >= Math.max(0, foot - 4); row--) {
    if (RULE.test(rows[row])) {
      bottom = row;
      break;
    }
  }
  let top = -1;
  if (bottom > 0) {
    for (let row = bottom - 1; row >= 0; row--) {
      if (RULE.test(rows[row])) {
        top = row;
        break;
      }
    }
  }
  if (top >= 0 && bottom - top >= 2 && /^[>!]/.test(rows[top + 1])) {
    const first = screen.lines[top + 1];
    // 感叹号换掉了提示符，运行完了也留着：算在敲的字里，不然看着像空的
    const shell = rows[top + 1].startsWith("!");
    const typed = rows.slice(top + 1, bottom).map((text, index) => (index === 0 ? text.replace(/^[>!] ?/, shell ? "!" : "") : text.replace(/^ {2}/, "")));
    // 程序给的建议（`Verify note.txt contents        ↵ send`，右边的提示是淡色的）不是人敲的字
    const ghost = typed.length === 1 && /\s{2,}↵ send$/.test(typed[0]) && (first.faint ?? 0) >= "↵ send".length;
    // 敲命令时右边淡色的参数提示（`/effort        [low | medium | …]`）也不是
    const hinted = !ghost && (first.faint ?? 0) > 0 && first.text.length - first.faint >= 2;
    if (hinted) typed[0] = first.text.slice(2, first.text.length - first.faint).trimEnd();
    const text = ghost ? "" : typed.join("\n").trim();
    const folded = FOLDED.exec(text);
    let draft;
    if (text === "") draft = { state: "empty" };
    else if (folded) draft = { state: "folded", lines: Number(folded[1]) };
    else if (typed.length >= screen.rows - AROUND) draft = { state: "partial", text };
    else draft = { state: "text", text, lines: typed.length };
    // 转圈的那一行在输入框（排着的话）上面几行里
    const queued = queue(rows, top);
    const over = queued?.head ?? top;
    let working = null;
    for (let row = over - 1; row >= Math.max(0, over - 8) && !working; row--) working = SPINNER.exec(rows[row]);
    // 标题前面：干活时是转圈的盲文点阵
    const spinning = /^[\u2800-\u28FF]/.test(screen.title ?? "");
    const busy = Boolean(working) || spinning;
    const timing = working?.[3] ?? "";
    // 连不上、在重试的写出来，不然看着像一直在干活
    const what = working?.[2] ? `${working[1]}… ${working[2]}` : /\bretrying\b/.test(timing) ? "Retrying…" : "";
    const secs = secondsOf(timing);
    // 输入框上面最后一行是 `> /clear`：在程序里新开了对话
    let before = top - 1;
    while (before >= 0 && rows[before].trim() === "") before--;
    const cleared = before >= 0 && /^> \/(clear|new|reset)$/.test(rows[before]);
    // 运行命令时状态行上不写权限模式
    const { mode, ...shown } = status(rows[bottom + 1] ?? "");
    return {
      noise: [...above(top), ...(foot < listed ? [[foot, rows.length - 1]] : [])],
      screen: "input",
      busy: busy ? "yes" : "no",
      // 干活时也收：排着，这一步做完交给模型
      can_send: true,
      draft,
      ...(busy
        ? {
            progress: {
              ...(secs === undefined ? {} : { secs }),
              why: /compact/i.test(working?.[1] ?? "") ? "compact" : "work",
              ...(what ? { what } : {}),
            },
          }
        : {}),
      ...(busy && queued ? { push: queued.push } : {}),
      ask: { state: "none", complete: false },
      status: shell || !mode ? shown : { ...shown, mode },
      ...(cleared ? { rebind: true } : {}),
    };
  }

  // 面板（选模型、思考深度、恢复会话）：有一行写着按键。提示在最底下，或在列表上面（恢复会话）
  let hintRow = -1;
  for (let row = end - 1; row >= Math.max(0, end - BOX_ROWS); row--) {
    if (KEYS.test(rows[row])) {
      hintRow = row;
      break;
    }
  }
  if (hintRow >= 0) {
    // 面板从上一条横线（或者敲的那条命令）下面开始
    let start = hintRow;
    while (start > 0 && !RULE.test(rows[start - 1]) && !/^> \//.test(rows[start - 1])) start--;
    const picker = panel(rows, start, hintRow);
    const named = rows.slice(start, end).find((text) => text.trim() !== "") ?? "";
    // 恢复会话的列表没有标题，第一行是表头
    const resuming = /^\s*Modified\s+Created\s+# Msg/.test(named);
    const title = picker ? "Select Model" : resuming ? "Resume Session" : named.trim().split(/\s{2,}/)[0].slice(0, 80);
    const { also, ...shown } = picker ?? {};
    return {
      noise: above(start),
      screen: "terminal",
      busy: "unknown",
      can_send: false,
      draft: { state: "unknown" },
      ask: {
        state: "present",
        mark: mark(["dialog", title]),
        kind: "dialog",
        title,
        complete: true,
        choices: /\besc to /i.test(rows[hintRow]) ? [{ id: "cancel", kind: "cancel", label: "", key: "esc" }] : [],
      },
      ...(picker ? { panel: shown } : {}),
      ...(also ? { panels: also } : {}),
      hint: rows[hintRow].trim(),
    };
  }
  // 开头那几行在、输入框还没画出来
  if (rows.slice(0, end).some((text) => BANNER.test(text))) return { ...unknown, screen: "starting" };
  return unknown;
}

module.exports = { view };
