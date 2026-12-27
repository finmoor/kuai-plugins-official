// 认画面：一屏字 → 现在是哪种界面。纯函数，样本在 samples/ 里。
//
// pi 的界面从下往上：状态行（花费、上下文、模型 • 思考深度）、目录行、横线、输入框、横线。干活时
// 输入框上面那条横线里带着转圈和「Working」。选模型这类面板把输入框换掉，下面那条横线还在。
// 输入框最高占屏幕的三成（至少五行），放不下的滚出去，横线中间写着「↑ 3 more」「↓ 1 more」。
"use strict";

const crypto = require("node:crypto");

const RULE = /^─+(?: [↑↓] \d+ more ─+)?$/;
// 干活时的上横线：`── ⠋ Working ─────`，滚出去几行的后面写着；窗口窄得写不下的只剩转圈
const BUSY_RULE = /^(?:── (\S) (.+?) ─{3,}(?: ↑ \d+ more ─+)?|─{0,3}[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]─+)$/;
// 输入框有几行滚出去了
const MORE = / [↑↓] \d+ more ─/;
// 状态行的右边：`gpt-6.1-sol • low`
const STATUS = /(\S+) • (off|minimal|low|medium|high|xhigh|max)$/;
// 程序把贴进去的长文字折成的记号：`[paste #1 +12 lines]`、`[paste #2 1234 chars]`
const FOLDED = /\[paste #\d+ (?:\+(\d+) lines|(\d+) chars)\]/;
// 在程序里新开了对话（/new）：清屏以后只有这一行
const FRESH = /^ ✓ New session started$/;
// 在程序里换到了别的对话（/resume）：重画那个对话，最后是这一行
const RESUMED = /^ Resumed session$/;
// 面板里的按键提示
const KEYS = /cancel|close|esc|ctrl\+|enter to/i;
// 排着的话列在输入框上面，最后是这一行
const QUEUED = /^ ↳ .+ to edit all queued messages$/;
// 重试时写的，后面跟着倒数：`Retrying (1/3) in 2s... (escape to cancel)`
const RETRY = /^Retrying \(\d+\/\d+\)/;

/** 输入框、面板的边：满宽的横线（话里也会有一行横线，没有这么宽）。 */
function edge(text, cols) {
  return (text.length >= cols && RULE.test(text)) || BUSY_RULE.test(text);
}

function mark(parts) {
  return crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 12);
}

// 一列选项选一个（启动时问信不信任这个目录）：两条横线之间是标题、说明、选项，`→` 指着一项，
// 最底下一行淡色的按键提示。带搜索、会滚动的面板（选模型）提示行写法不同，不算。
function menu(screen, rows, bottom) {
  let hintRow = bottom - 1;
  while (hintRow >= 0 && rows[hintRow].trim() === "") hintRow--;
  if (hintRow < 0) return null;
  const hint = screen.lines[hintRow];
  if ((hint.faint ?? 0) < hint.text.trim().length || !/navigate\s+enter select/i.test(hint.text)) return null;
  let top = hintRow;
  while (top > 0 && !edge(rows[top - 1], screen.cols)) top--;
  // 上面那条横线滚出去了：没读全
  if (top === 0) return null;
  let end = hintRow;
  while (end > top && rows[end - 1].trim() === "") end--;
  let start = end;
  while (start > top && rows[start - 1].trim() !== "") start--;
  const pointed = rows.slice(start, end).filter((text) => /^\s*→ \S/.test(text));
  if (pointed.length !== 1) return null;
  // 选项的字从这一列开始；更靠左的是上一项折下来的
  const col = pointed[0].indexOf("→") + 2;
  const options = [];
  for (const text of rows.slice(start, end)) {
    const at = text.search(/\S/);
    if (text === pointed[0]) options.push({ label: text.slice(col).trim(), selected: true });
    else if (at === col) options.push({ label: text.trim(), selected: false });
    else if (at < col && options.length > 0) options[options.length - 1].label += ` ${text.trim()}`;
    else return null;
  }
  const heading = rows.slice(top, start).map((text) => text.trim()).filter((text) => text !== "");
  if (options.length < 2 || heading.length === 0) return null;
  const choices = options.map((option, at) => ({
    id: `o${at + 1}`,
    kind: "other",
    label: option.label,
    ...(option.selected ? { selected: true } : {}),
  }));
  if (/cancel/i.test(hint.text)) choices.push({ id: "cancel", kind: "cancel", label: "", key: "esc" });
  return {
    noise: [[0, top - 1], ...(bottom + 1 < rows.length ? [[bottom + 1, rows.length - 1]] : [])],
    screen: "ask",
    busy: "no",
    can_send: false,
    draft: { state: "unknown" },
    ask: {
      state: "present",
      mark: mark(["menu", ...heading, "\u0001", ...options.map((option) => option.label)]),
      kind: "menu",
      title: heading[0].slice(0, 80),
      ...(heading.length > 1 ? { detail: heading.slice(1).join("\n") } : {}),
      complete: true,
      choices,
      nav: { prev: "up", next: "down", confirm: "enter" },
    },
    hint: hint.text.trim(),
  };
}

// 选模型的面板（/model）：一行一个 `名字 [提供方]`，`→` 指着一项。kuaid 替人换模型时照它挪、按回车
// （只管这一个会话；Ctrl+S 才是存成默认）。
function modelPanel(rows, start, end, hint) {
  if (!/enter to select/i.test(hint)) return null;
  const options = [];
  for (const text of rows.slice(start, end)) {
    const found = /^(→|\s)\s+(✓\s+)?(\S+) \[([^\]]+)\]/.exec(text);
    if (found) options.push({ id: `${found[4]}/${found[3]}`, label: found[3], ...(found[1] === "→" ? { pointed: true } : {}), ...(found[2] ? { current: true } : {}) });
  }
  if (options.length < 2 || options.filter((option) => option.pointed).length !== 1) return null;
  return { id: "model", options, prev: "up", next: "down", apply: "enter" };
}

/**
 * 输入框上面最后一个「换了对话」的记号：{kind: "fresh" | "resumed", above: 它上面各行的字}，没有是 null。
 * 认会话时用（main.js）：`/new` 之后等新文件，`/resume` 之后照屏幕上重画的对话找是哪个。
 */
function marker(screen) {
  const seen = view(screen);
  if (!seen.rebind) return null;
  const rows = screen.lines.map((line) => line.text);
  for (let row = seen.noise[0][1]; row >= 0; row--) {
    if (FRESH.test(rows[row])) return { kind: "fresh", above: rows.slice(0, row) };
    if (RESUMED.test(rows[row])) return { kind: "resumed", above: rows.slice(0, row) };
  }
  return null;
}

function view(screen) {
  const rows = screen.lines.map((line) => line.text);
  const unknown = { screen: "unknown", busy: "unknown", can_send: false };
  // 最后一条横线：它下面是目录行、状态行
  let bottom = -1;
  for (let row = rows.length - 1; row >= 0; row--) {
    if (rows[row].length >= screen.cols && RULE.test(rows[row])) {
      bottom = row;
      break;
    }
  }
  const asked = bottom < 0 ? null : menu(screen, rows, bottom);
  if (asked) return asked;
  const footer = bottom < 0 ? [] : rows.slice(bottom + 1).filter((text) => text.trim() !== "");
  // 敲 `/`、`@` 时输入框下面弹出候选（一行一项，`→` 指着一项），排在目录行上面：还是输入框
  const suggesting =
    footer.length > 3 && STATUS.test(footer[footer.length - 1]) && footer.slice(0, -2).every((text) => /^(→ | {2})\S/.test(text));
  if (bottom < 0 || footer.length === 0 || (footer.length > 3 && !suggesting)) {
    // 刚起来：横线和状态行还没画出来
    const blank = rows.every((text) => text.trim() === "");
    return blank || rows.some((text) => /^ [▀█ ]+ v\d/.test(text)) ? { ...unknown, screen: "starting" } : unknown;
  }
  const found = STATUS.exec(footer[footer.length - 1]);
  const status = found ? { effort: found[2] } : {};

  // 输入框上面那条横线
  let top = bottom - 1;
  while (top >= 0 && !edge(rows[top], screen.cols)) top--;
  // 面板（选模型、恢复会话、设置）把输入框换掉：里面有整行淡色的按键提示（人敲的字不是淡色的）。提示
  // 在最底下（选模型）或在标题下面（恢复会话）；上面那条横线滚出去了的只看最底下一行
  let last = bottom - 1;
  while (last > top && rows[last].trim() === "") last--;
  let hintRow = -1;
  for (let row = last; row > top && row >= (top < 0 ? last : 0); row--) {
    const text = rows[row].trim();
    if (text !== "" && (screen.lines[row].faint ?? 0) >= text.length && KEYS.test(text)) {
      hintRow = row;
      break;
    }
  }
  const hint = hintRow < 0 ? null : screen.lines[hintRow];
  const panel = hint !== null;
  // 比输入框最高的还高：不是输入框
  const tall = bottom - top - 1 > Math.max(5, Math.floor(screen.rows * 0.3));
  if (!panel && (top < 0 || tall)) return { ...unknown, status };
  if (panel) {
    // 到终端里操作，给一个「关掉」
    let start = hintRow;
    while (start > 0 && !edge(rows[start - 1], screen.cols)) start--;
    // 标题那一行右边可能还有别的（恢复会话的筛选条件）
    const picker = modelPanel(rows, start, hintRow, hint.text);
    // 选模型的面板没有标题（第一行是一句提醒）
    const title = picker ? "Select model" : (rows.slice(start, bottom).find((text) => text.trim() !== "") ?? "").trim().split(/\s{2,}/)[0].slice(0, 80);
    return {
      noise: start > 0 ? [[0, start - 1]] : [],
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
        choices: [{ id: "cancel", kind: "cancel", label: "", key: "esc" }],
      },
      status,
      ...(picker ? { panel: picker } : {}),
      hint: rows[hintRow].trim(),
    };
  }

  const working = BUSY_RULE.exec(rows[top]);
  const typed = rows.slice(top + 1, bottom);
  const text = typed.join("\n").trim();
  const folded = FOLDED.exec(text);
  let draft;
  if (MORE.test(rows[top]) || MORE.test(rows[bottom])) draft = { state: "partial", text };
  else if (text === "") draft = { state: "empty" };
  else if (folded) draft = { state: "folded", ...(folded[1] ? { lines: Number(folded[1]) } : { chars: Number(folded[2]) }) };
  else draft = { state: "text", text, lines: typed.length };
  // 有话排着：按 Esc 停下，它们回到输入框里，kuaid 接着按回车。框里有别的字时会混在一起，不做
  let above = top - 1;
  while (above >= 0 && rows[above].trim() === "") above--;
  const queued = working && draft.state === "empty" && above >= 0 && QUEUED.test(rows[above]);
  const doing = working?.[2] ?? "";
  const retry = RETRY.exec(doing);
  return {
    // 输入框以上的不依据（回答在往上滚、转圈在变）；状态行里的用量也在变
    noise: [
      [0, top],
      [bottom + 1, rows.length - 1],
    ],
    screen: "input",
    busy: working ? "yes" : "no",
    // 干活时也收：排着，这一步做完交给模型
    can_send: true,
    draft,
    ...(working ? { progress: { why: /compact/i.test(doing) ? "compact" : "work", ...(retry ? { what: `${retry[0]}…` } : {}) } } : {}),
    ...(queued ? { push: "esc" } : {}),
    ask: { state: "none", complete: false },
    status,
    ...(rows.slice(0, top).some((text) => FRESH.test(text) || RESUMED.test(text)) ? { rebind: true } : {}),
  };
}

/** 上下文一共多大：状态行上写着 `2.7%/272k`、`?/1.0M`。没写的是 0。 */
function roomOf(screen) {
  const line = screen.lines.findLast((one) => one.text.trim() !== "")?.text ?? "";
  const [, size, unit] = /(?:\?|\d%)\/([\d.]+)([kM]?)/.exec(line) ?? [];
  return size ? Math.round(Number(size) * { k: 1e3, M: 1e6, "": 1 }[unit]) : 0;
}

module.exports = { marker, roomOf, view };
