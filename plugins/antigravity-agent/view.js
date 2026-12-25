// 认画面：一屏字 → 现在是哪种界面。纯函数，样本在 samples/ 里。
//
// Antigravity CLI 的界面（1.6.4）从下往上：状态行（左边 `? for shortcuts`、`esc to cancel`，右边
// `auto · Gemini Neon · low`，「每次询问」时没有前面的模式）、横线、输入框（`> ` 开头，续行缩进两格）、横线。
// 横线和窗口一样宽；对话里分隔用的短一截。干活时输入框上面有转圈的一行（`⣾ Generating...`）。
//
// 补全菜单、`/model` 这些面板画在输入框和状态行中间；要人批准、问人时整个输入框换成
// `Command`、`Question` 这样的标题、横线、内容、按键提示。
"use strict";

const crypto = require("node:crypto");

const { EFFORTS, idOf } = require("./models.js");

/** 转圈那行括号里的一段时长（`39s`、`1h 2m 3s`、`1d 4h 2m`）是多少秒，没写是 undefined。 */
function secondsOf(text) {
  const span = text.split("·").map((part) => part.trim()).find((part) => /^(\d+[dhms] ?)+$/.test(part));
  const unit = { d: 86400, h: 3600, m: 60, s: 1 };
  return span && [...span.matchAll(/(\d+)([dhms])/g)].reduce((sum, [, count, name]) => sum + Number(count) * unit[name], 0);
}

const MODES = { auto: "auto", plan: "plan", "accept-edits": "edits" };
// 贴进去的长文字折成的记号：`[Pasted text #1 +40 lines]`、`[Pasted text #3 1098 chars]`
const FOLDED = /\[Pasted text #\d+ (?:\+(\d+) lines|(\d+) chars)\]/g;
const HIDDEN = /^[↑↓] \d+ more lines?$/;
const SPINNER = /^[\u2801-\u28FF] (.+)$/;
const ATTACHED = /^\s*▸ 📎 (\d+) media attached \(/;
const LEFT = /^(\? for shortcuts|esc to cancel|activated bash mode)/;
const INTERRUPTED = /^\s*⎿\s+Interrupted · /;
const BANNER = /Antigravity CLI \d+\.\d+/;
// 问人的那些框最底下的按键提示，补全菜单的不是
const ASKING = /^\s*(↑\/↓ Navigate\b(?!.*\btab Complete$)|enter Submit\b.* · esc Back\b)/;
// 只有几个选项的一屏（信任目录、选登录方式）最底下的按键提示
const MENU = /^\s*↑\/↓ Navigate · enter (Confirm|Select|Continue)$/;
// 面板最底下的按键提示（窄了会折行）
const KEYS = /^\s*Keyboard: |^\s*↑\/↓ Scroll\b|\besc (close|cancel|exit|go back|back|clear)\b/i;
// 这些框横线下面头一行的样子：滚出去的那几行里照它认
const OPENING = /^(Requesting permission for:|Question\b)|^\S.*  (\+\d+|-\d+)/;
// 提问的上边滚出了屏幕：往回要这么多行
const OVER = 200;
const OPTION = /^([>›]| ) (\d+)\. (?:\[([ x✓])\] )?(\S.*)$/;
// 问的是什么 → 要批准的是什么
const ABOUT = [
  [/^(Run this command|Allow sandbox bypass)/, "command"],
  [/^(Accept this file edit|Allow creation of this file)/, "edit"],
  [/^Allow access to this URL/, "web"],
  [/^Allow calling this tool/, "tool"],
];
const TITLES = { command: "Command", edit: "Pending edit" };

function mark(parts) {
  return crypto.createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/** 第 `top` 行以上都不依据（对话在往上滚）。 */
function above(top) {
  return top > 0 ? [[0, top - 1]] : [];
}

/**
 * 状态行：左边写着什么（`? for shortcuts`），右边的模型、思考深度、权限模式。不是状态行是 null。窄了先省掉右边，
 * 有提问时右边再多几段（`⚑ 1 needs you`）。
 */
function footer(text) {
  const chunks = text.trim().split(/\s{2,}/);
  const known = LEFT.test(chunks[0]);
  const left = known || chunks.length > 1 ? chunks.shift() : "";
  const parts = (chunks.at(-1) ?? "").split(" · ").map((part) => part.trim());
  const mode = Object.hasOwn(MODES, parts[0]) ? MODES[parts.shift()] : "supervised";
  const plans = parts[0] === "Orchestrator";
  const [name = "", effort] = plans ? parts.slice(1) : parts;
  const deep = EFFORTS.includes(effort);
  if (!known && !deep) return null;
  if (!/^[A-Z]/.test(name)) return { left, status: {} };
  return { left, status: { model: plans ? idOf("Orchestrator", name) : idOf(name), ...(deep && !plans ? { effort } : {}), mode } };
}

/** 折成了摘要的：一共几行、几个字，框里另外的字也算上。 */
function folded(text) {
  let chars = 0;
  const open = text.replace(FOLDED, (_, rows, count) => {
    if (count) {
      chars += Number(count);
      return "";
    }
    return "\n".repeat(Math.max(0, Number(rows) - 1));
  });
  return chars > 0 ? { state: "folded", chars: chars + open.length } : { state: "folded", lines: open.split("\n").length };
}

/** 输入框里的字。`top`、`bottom` 是上下两条横线。 */
function draftOf(lines, rows, top, bottom) {
  const first = lines[top + 1];
  const typed = rows.slice(top + 1, bottom).map((text) => text.slice(2));
  // 占位的提示、补在后面的参数提示都是淡色的
  const faint = first.faint ?? 0;
  if (faint > 0) typed[0] = first.text.slice(2, Math.max(2, first.text.length - faint)).trimEnd();
  // 直接运行命令的那种：`!` 在输入框外面，也算没清空
  if (first.text.startsWith("!")) typed[0] = `!${typed[0]}`;
  const images = Number(ATTACHED.exec(rows[top - 1] ?? "")?.[1] ?? 0);
  const text = typed.join("\n").trim();
  if (text === "") return images > 0 ? { state: "text", text: "", images } : { state: "empty" };
  const more = images > 0 ? { images } : {};
  if (typed.some((row) => HIDDEN.test(row.trim()))) return { state: "partial", text: typed.filter((row) => !HIDDEN.test(row.trim())).join("\n").trim(), ...more };
  FOLDED.lastIndex = 0;
  if (FOLDED.test(text)) return { ...folded(text), ...more };
  return { state: "text", text, lines: typed.length, ...more };
}

/** 输入框上下两条横线：最底下的那一对，中间头一行以 `>` 开头（打了 `!` 的是 `!`）、后面的都缩进。 */
function box(rows, cols) {
  const rule = (row) => rows[row]?.length >= cols && /^─+$/.test(rows[row]);
  for (let bottom = rows.length - 1; bottom > 1; bottom--) {
    if (!rule(bottom)) continue;
    let top = bottom - 1;
    while (top >= 0 && !rule(top) && /^( {2}|$)/.test(rows[top])) top--;
    if (/^[>!]( |$)/.test(rows[top] ?? "") && rule(top - 1)) return { top: top - 1, bottom };
  }
  return null;
}

/** 现在指着的这一行：`> Gemini Neon       (current)`。 */
function modelRow(text) {
  const found = /^([> ]) (\S.*?)(\s+\(current\))?$/.exec(text);
  if (!found) return null;
  const [, pointer, label, current] = found;
  return { id: idOf(label), label, ...(pointer === ">" ? { pointed: true } : {}), ...(current ? { current: true } : {}) };
}

/** 一排档位：滑块那一行（`●━━◉──○`）下面写着各档的名字，滑块在哪个名字上面就是哪一档。 */
function slider(rows) {
  const at = rows.findIndex((text) => /[◂●○◉].*◉|◉.*[●○▸]/.test(text));
  if (at < 0) return null;
  const column = rows[at].indexOf("◉");
  const names = [...(rows[at + 1] ?? "").matchAll(/[a-z]+/g)].filter(([name]) => EFFORTS.includes(name));
  if (names.length < 2) return null;
  const away = ({ index, 0: name }) => Math.max(index - column, column - (index + name.length - 1), 0);
  const near = names.reduce((a, b) => (away(b) < away(a) ? b : a));
  return {
    id: "effort",
    options: names.map((one) => ({ id: one[0], label: one[0], ...(one === near ? { pointed: true } : {}) })),
    prev: "left",
    next: "right",
    apply: "enter",
  };
}

/** 换模型、思考深度的面板。`rows` 是面板的那几行。 */
function panels(title, rows) {
  const effort = slider(rows);
  if (title === "Set Effort") return effort ? [effort] : [];
  // 窗口矮了看不到标题
  if (title !== "Switch Model" && !rows.some((text) => /^\W*(Effort|Planner|Executor)\b.*◉/.test(text))) return [];
  // 模型的列表：搜索框下面一段连着的行
  const from = rows.findIndex((text) => /^\s+─+$/.test(text));
  if (from < 0) return [];
  let start = from + 1;
  while (start < rows.length && rows[start] === "") start++;
  let end = start;
  while (end < rows.length && rows[end] !== "") end++;
  const options = rows.slice(start, end).map(modelRow).filter(Boolean);
  if (options.filter((option) => option.pointed).length !== 1) return [];
  return [{ id: "model", options, prev: "up", next: "down", apply: "enter" }, ...(effort ? [effort] : [])];
}

/** 一个面板：能换模型、思考深度的带上它的选项，别的只能到终端操作、在这里只能关掉。`rows` 是面板的那几行。 */
function dialog(top, rows, foot) {
  const heading = rows.find((text) => text !== "" && !/\(tab to cycle\)$/.test(text)) ?? "";
  const shown = heading.trim().replace(/^└ /, "").split(/\s{2,}/)[0].slice(0, 80);
  const [panel, ...others] = panels(shown, rows);
  // 窗口矮了，看得见的头一行不是标题
  const title = panel?.id === "model" ? "Switch Model" : top < 0 && !shown.startsWith("main › ") ? "Antigravity CLI" : shown;
  return {
    noise: above(top),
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
    ...(panel ? { panel } : {}),
    ...(others.length > 0 ? { panels: others } : {}),
    ...(foot ? { status: foot.status } : {}),
    hint: rows.at(-1).trim(),
  };
}

/** `/artifact` 里等人过目的那一份：`› □ new implementation_plan.md   open  approve reject`。 */
function reviewed(rows) {
  if (!/^Action required\b/.test(rows.find((text) => text !== "") ?? "")) return null;
  return rows.map((text) => /^[›>] \S (?:(?:new|updated|edited) )?(\S.*?)\s+open\s+approve\s+reject\b/.exec(text)?.[1]).find(Boolean) ?? null;
}

/** 选项各是什么意思，照程序的写法。 */
function meaning(label) {
  if (/^Yes\b/.test(label)) {
    if (/\(Persist to |\balways allow non-workspace/.test(label)) return "always";
    if (/\bin this conversation\b|\bfor this (conversation|task)\b|\buntil you exit\b/.test(label)) return "session";
    return "allow";
  }
  // 「一直拒绝」不只管这一次，照它的原话显示
  if (/^No\b/.test(label)) return /\balways deny\b/.test(label) ? "other" : "deny";
  return "other";
}

/** 折开的下一截接回去：在空格处折的补上空格，在连字符后面折的不用。 */
const rejoin = (text, more) => text + (/\w-$/.test(text) ? "" : " ") + more;

/**
 * 编了号的选项，从下往上找到第一项；折行的接回上一项。回 `{from, options}`，没有是 null。
 */
function numbered(rows, end) {
  const options = [];
  let rest = [];
  for (let row = end; row >= 0; row--) {
    const found = OPTION.exec(rows[row]);
    if (!found) {
      // 折下来的那半行：顶格或缩进，中间不隔空行
      if (rows[row] === "" || rest.length >= 6) return null;
      rest.unshift(rows[row].trim());
      continue;
    }
    options.unshift({
      number: Number(found[2]),
      pointed: found[1] !== " ",
      box: found[3],
      label: rest.reduce(rejoin, found[4].trim()),
    });
    rest = [];
    if (options[0].number === 1) return { from: row, options };
  }
  return null;
}

/** 要人批准：横线下面是要做的事（命令、改动），再下面一句问话、编了号的选项。 */
function approve(rows, cols, { title, start, from, options }) {
  const inside = rows.slice(start, from).filter((text) => !/^\s+shift\+tab to auto-approve/.test(text));
  const trim = () => {
    while (inside.at(-1) === "") inside.pop();
  };
  trim();
  const question = inside.pop() ?? "";
  trim();
  const about = ABOUT.find(([pattern]) => pattern.test(question))?.[1];
  const reason = inside.findIndex((text) => /^Reason: /.test(text));
  const why = reason >= 0 ? inside.splice(reason).join(" ").trim() : "";
  trim();
  let detail = [question, why];
  if (about === "edit") {
    // 头一行是文件和改了几行，下面是对比
    const [file] = inside.splice(0, 1);
    detail = [file?.replace(/  (\+\d+)?( ?-\d+)?$/, ""), why];
  } else if (/^Requesting permission for:/.test(inside[0])) inside.shift();
  while (inside[0] === "") inside.shift();
  // 命令照窗口宽度折开了：下一行头一个词放得下的是它自己换的行，放不下的接回去
  const width = cols - 6;
  const body = [];
  let last = 0;
  for (const text of inside) {
    if (about === "edit") body.push(text);
    else if (body.length === 0) body.push(text.trimStart());
    else if (last + 1 + text.split(" ")[0].length <= width) body.push(text);
    else body.push(last >= width ? body.pop() + text : rejoin(body.pop(), text));
    last = text.length;
  }
  const choices = [];
  for (const { number, pointed, label } of options) {
    // 第二个「Yes」是没见过的：不当成批准这一次，照原话显示
    const kind = meaning(label) === "allow" && choices.some((choice) => choice.kind === "allow") ? "other" : meaning(label);
    choices.push({
      id: kind === "other" || choices.some((choice) => choice.kind === kind) ? `${kind}${number}` : kind,
      kind,
      label,
      key: String(number),
      ...(pointed ? { selected: true } : {}),
      ...(kind === "session" || kind === "always" ? { scope: /\bfor (commands? that .+?)(?: \(Persist to .*)?$/.exec(label)?.[1] ?? label.replace(/^Yes, (and )?/, "") } : {}),
    });
  }
  return {
    kind: "approve",
    // 标题刚好滚出去了的，照问话补上
    title: title || TITLES[about] || question,
    detail: detail.filter(Boolean).join("\n"),
    ...(body.length > 0 ? { body } : {}),
    // 放不下的，程序写着还有几行
    complete: !inside.some((text) => /^\s*(…|\.\.\.|↑|↓).*\bmore\b/.test(text)),
    ...(about ? { about } : {}),
    ...(about !== "edit" && inside.length > 1 ? { guess: true } : {}),
    choices,
  };
}

/** 一个子代理要批准的事出成的提问。`tool` 是工具名，`who` 是哪个子代理。 */
function agentAsk(top, foot, { tool, who, body, choices }) {
  return {
    noise: above(top),
    screen: "ask",
    busy: "no",
    can_send: false,
    draft: { state: "unknown" },
    ask: { state: "present", mark: mark(["agent", tool, who, ...body, "\u0001", ...choices.map((one) => one.label)]), kind: "approve", title: tool, detail: who, body, complete: true, ...(tool === "Bash" ? { about: "command" } : {}), choices },
    ...(foot ? { status: foot.status } : {}),
  };
}

/**
 * 子代理要批准，主代理停在输入框上，写在输入框上面：` ┃ self: Ping Runner needs approval for Bash`，空一行是要做的事，
 * 末尾 ` ┃ ctrl+k approve · alt+j manage`。`box` 是输入框上面那条横线。
 */
function blocked(rows, box, foot) {
  if (!/^ ┃ ctrl\+k approve\b/.test(rows[box - 1] ?? "")) return null;
  let top = box - 1;
  while (top > 0 && !/ needs approval for /.test(rows[top]) && rows[top].startsWith(" ┃")) top--;
  const [, who, tool] = /^ ┃ (.+) needs approval for (.+)$/.exec(rows[top]) ?? [];
  if (!tool) return null;
  const body = rows.slice(top + 1, box - 1).map((text) => text.replace(/^ ┃ ?/, "")).filter((text) => text !== "" && !/^─+$/.test(text));
  const choices = [
    { id: "allow", kind: "allow", label: "approve", key: "ctrl+k" },
    { id: "manage", kind: "other", label: "manage", key: "alt+j" },
  ];
  return agentAsk(top, foot, { tool, who, body, choices });
}

/** 打开了要批准的那个子代理的一页：`⚠ Approval Required`、`> Bash`、要做的事、编了号的选项。 */
function managed(rows, foot) {
  const from = rows.findIndex((text) => /^\s*⚠ Approval Required$/.test(text));
  const tool = /^\s*> (\S.*)$/.exec(rows[from + 1] ?? "")?.[1];
  if (from < 0 || !tool) return null;
  const rest = rows.slice(from + 2);
  const count = rest.findIndex((text) => text === "" || /^\s*─+$/.test(text));
  const inside = rest.slice(0, count < 0 ? undefined : count);
  const first = inside.findIndex((text) => /^\s+[> ] 1\. /.test(text));
  if (first < 0) return null;
  const choices = inside.slice(first).flatMap((text) => {
    const [, pointer, key, label] = /^\s+([> ]) (\d+)\. (\S.*)$/.exec(text) ?? [];
    const kind = label && meaning(label);
    return label ? [{ id: `${kind}${key}`, kind, label, key, ...(pointer === ">" ? { selected: true } : {}) }] : [];
  });
  const who = rows.find((text) => /^\s*main › /.test(text))?.trim().replace(/^main › /, "") ?? "";
  return agentAsk(0, foot, { tool, who, body: inside.slice(0, first).map((text) => text.trim()), choices: [...choices, { id: "cancel", kind: "cancel", label: "", key: "esc" }] });
}

/** `Question 1/2: 题` → [第几题, 题]。题的下面空一行才是选项。 */
function posed(rows, start, end) {
  const text = rows.slice(start, end).join("\n").trim();
  const [, at = "", title = text] = /^Question(?: (\d+\/\d+))?: ([\s\S]+)$/.exec(text) ?? [];
  return { title, ...(at ? { detail: at } : {}) };
}

/** 程序问人：`Question 1/2: 题`，单选的 `1. 苹果`，多选的 `1. [ ] 奶酪`，末尾一项 `Write-in...` 自己写。 */
function question(rows, { start, from, options }) {
  const many = options.some((option) => option.box !== undefined);
  const choices = [];
  let own = false;
  for (const { number, pointed, box: ticked, label } of options) {
    if (/^Write-in\b/.test(label) && ticked === undefined) {
      own = pointed;
      // 多选里自己写的那一项要另开一屏，勾选的对不上：只能到终端写
      if (many) continue;
    }
    choices.push({ id: `o${number}`, kind: "other", label, ...(pointed ? { selected: true } : {}), ...(ticked && ticked !== " " ? { checked: true } : {}) });
  }
  // 指着「自己写」时回车是打开它，不是交
  if (many) choices.push({ id: "submit", kind: "submit", label: "", ...(own ? {} : { key: "enter" }) });
  choices.push({ id: "cancel", kind: "cancel", label: "", key: "esc" });
  return {
    kind: "question",
    ...posed(rows, start, from),
    complete: true,
    choices,
    nav: { prev: "up", next: "down", confirm: "enter", ...(many ? { toggle: "space" } : {}) },
  };
}

/** 提问里自己写的那一屏：`Your answer:` 下面写字。 */
function writing(rows, { start, from }) {
  // 选项还画在上面
  let last = from - 1;
  while (last > start && rows[last] === "") last--;
  const label = rows.slice(from + 1).map((row) => row.trim()).join(" ").replace(/^> ?/, "").trim();
  return {
    kind: "question",
    ...posed(rows, start, numbered(rows, last)?.from ?? from),
    complete: true,
    choices: [
      { id: "text", kind: "text", label, selected: true },
      { id: "cancel", kind: "cancel", label: "", key: "esc" },
    ],
    nav: { prev: "up", next: "down", confirm: "enter" },
  };
}

/** 要人确认、问人的那一屏：`hint` 是按键提示那一行。不是的是 null。`over` 是滚出屏幕顶上的几行。 */
function asked(shown, cols, hint, foot, over) {
  const rows = [...over, ...shown];
  let end = over.length + hint - 1;
  while (end >= 0 && rows[end] === "") end--;
  const seen = { screen: "ask", busy: "no", can_send: false, draft: { state: "unknown" }, ...(foot ? { status: foot.status } : {}) };
  // 标题和它下面的横线
  let rule = end;
  while (rule >= 0 && !(rows[rule].length >= cols && /^─+$/.test(rows[rule]))) rule--;
  let start = rule + 1;
  while (start < end && rows[start] === "") start++;
  const known = rule >= 0 && (over.length === 0 ? rule > 0 || OPENING.test(rows[start]) : rule > over.length || OPENING.test(rows[start]));
  if (!known) {
    // 上边滚出去了
    if (!rows.slice(over.length).some((text) => OPTION.test(text))) return null;
    return { ...seen, noise: [], ask: { state: "unknown", complete: false }, ...(over.length > 0 ? {} : { above: OVER }) };
  }
  const top = Math.max(rule - 1, 0);
  const title = rule > 0 ? rows[top].trim() : "";
  let answer = -1;
  for (let row = end; row >= start; row--) if (/^\s*Your answer:/.test(rows[row])) answer = row;
  let ask;
  if (answer >= 0) ask = writing(rows.slice(0, end + 1), { start, from: answer });
  else {
    const found = numbered(rows, end);
    if (!found || found.from <= start || found.options.length < 2 || found.options.filter((one) => one.pointed).length !== 1) return null;
    const what = { title, start, ...found };
    ask = /^Question\b/.test(title || rows[start]) ? question(rows, what) : approve(rows, cols, what);
  }
  const names = ask.choices.filter((choice) => choice.kind !== "text").map((choice) => choice.label);
  return {
    noise: above(top - over.length),
    ...seen,
    ask: { state: "present", mark: mark([ask.kind, answer >= 0 ? "text" : "", ask.title, ask.detail ?? "", ...(ask.body ?? []), "\u0001", ...names]), ...ask },
  };
}

/** 占着整屏的几选一：信任目录、选登录方式。`hint` 是按键提示那一行。不是的是 null。 */
function picking(rows, hint, foot) {
  let end = hint - 1;
  while (end >= 0 && rows[end] === "") end--;
  const options = [];
  let row = end;
  for (; row >= 0; row--) {
    const [, pointer, label] = /^ ?([> ]) (?:\d+\. )?(\S.*)$/.exec(rows[row]) ?? [];
    if (!label) break;
    options.unshift({ label, pointed: pointer === ">" });
  }
  if (options.length < 2 || options.filter((one) => one.pointed).length !== 1) return null;
  // 上面的几段话，到程序的标志、别的程序的字为止
  const said = [];
  let words = [];
  const cut = () => {
    // 折开的接回去；折开的路径中间没有空格
    if (words.length > 0) said.unshift(words.join(words[0].includes(" ") ? " " : ""));
    words = [];
  };
  const adjacent = rows[row] !== "";
  let top = row;
  for (; top >= 0 && said.length < 5 && !/[▀▄─>]/.test(rows[top]); top--) {
    if (rows[top] === "") cut();
    else words.unshift(rows[top].trim());
  }
  cut();
  const at = adjacent ? said.length - 1 : said.findLastIndex((text) => text.endsWith("?"));
  if (at < 0) return null;
  const [title] = said.splice(at, 1);
  const choices = options.map(({ label, pointed }, index) => ({ id: `o${index + 1}`, kind: "other", label, ...(pointed ? { selected: true } : {}) }));
  return {
    noise: above(top + 1),
    screen: "ask",
    busy: "no",
    can_send: false,
    draft: { state: "unknown" },
    ask: {
      state: "present",
      mark: mark(["menu", title, ...said, ...options.map((one) => one.label)]),
      kind: "menu",
      title,
      detail: said.join("\n"),
      complete: true,
      choices,
      nav: { prev: "up", next: "down", confirm: "enter" },
    },
    ...(foot ? { status: foot.status } : {}),
  };
}

/** `read` 按名字读一份等人过目的计划：`{file, body}`，读不到是 null。 */
function view(screen, read = () => null) {
  // 状态行、提示里有制表符
  const lines = screen.lines.map((line) => ({ ...line, text: line.text.replaceAll("\t", " ").trimEnd() }));
  const rows = lines.map((line) => line.text);
  const unknown = { screen: "unknown", busy: "unknown", can_send: false };
  let end = rows.length;
  while (end > 0 && rows[end - 1] === "") end--;
  if (end === 0) return { ...unknown, screen: "starting" };

  const foot = footer(screen.lines[end - 1].text.replaceAll("\t", "  "));
  let last = end - 1 - (foot ? 1 : 0);
  while (last > 0 && rows[last] === "") last--;

  if (ASKING.test(rows[last])) {
    const over = (screen.over ?? []).map((line) => line.text.replaceAll("\t", " ").trimEnd());
    const found = asked(rows, screen.cols, last, foot, over);
    if (found) return found;
  }

  if (MENU.test(rows[last])) {
    const found = picking(rows, last, foot);
    if (found) return found;
  }

  const found = box(rows.slice(0, end), screen.cols);
  if (found) {
    const { top, bottom } = found;
    const under = rows.slice(bottom + 1, last + 1);
    const menu = /\btab Complete$/.test(rows[last]);
    if (last > bottom && !menu && KEYS.test(rows[last])) {
      const seen = dialog(top, under, foot);
      // 等人过目的计划：全文读得到的才出成批准计划，按的键管指着的那一份
      const name = reviewed(under);
      const plan = name && read(name);
      if (!plan) return seen;
      const choices = [
        { id: "allow", kind: "allow", label: "Approve", key: "y" },
        { id: "deny", kind: "deny", label: "Reject", key: "n" },
        { id: "cancel", kind: "cancel", label: "", key: "esc" },
      ];
      return { ...seen, screen: "ask", ask: { state: "present", mark: mark(["plan", plan.file]), kind: "plan", title: name, body: plan.body, file: plan.file, complete: true, choices } };
    }
    // 在跑的子代理列在输入框下面，再一条横线；临时的提示（`press esc again to rewind`）一两行。别的没见过
    const agents = under.findIndex((text) => /^─+$/.test(text));
    if (!menu && under.slice(agents + 1).filter((text) => text !== "").length > 2) return unknown;
    // 它们在跑，主代理停在输入框上：回话来了接着干，这一轮没完。人打断了的不算
    let said = top - 1;
    while (said > 0 && rows[said] === "") said--;
    const helping = under.slice(0, agents + 1).some((text) => /^\s*● Agent\(/.test(text)) && !INTERRUPTED.test(rows[said] ?? "");
    const waits = blocked(rows, top, foot);
    if (waits) return waits;
    let spinning = null;
    for (let row = top - 1; row >= Math.max(0, top - 6) && !spinning; row--) spinning = SPINNER.exec(rows[row]);
    // 框里有字时左边是空的，只看得到转圈
    const own = Boolean(spinning) || (foot?.left === "esc to cancel" && !menu);
    const busy = own || helping;
    const compact = /^Compacting conversation/.test(spinning?.[1] ?? "");
    const secs = compact ? secondsOf(/\(([^)]*)/.exec(spinning[1])?.[1] ?? "") : undefined;
    return {
      noise: [...above(top), ...(!menu && last > bottom ? [[bottom + 1, last]] : [])],
      screen: "input",
      busy: busy ? "yes" : "no",
      // 这时按 Esc 停不了它们，按两下还会打开回退面板
      ...(busy && !own ? { only_subtasks: true } : {}),
      // 干活时也收：排着，这一步做完交给模型
      can_send: true,
      draft: draftOf(lines, rows, top, bottom),
      ...(busy ? { progress: { ...(secs === undefined ? {} : { secs }), why: compact ? "compact" : "work" } } : {}),
      ask: { state: "none" },
      status: foot?.status ?? {},
    };
  }

  if (KEYS.test(rows[last])) return managed(rows, foot) ?? dialog(-1, rows.slice(0, last + 1), foot);
  // 开头那几行在、输入框还没画出来
  if (rows.some((text) => BANNER.test(text))) return { ...unknown, screen: "starting" };
  return unknown;
}

/**
 * 输入框上面最后写着这一轮是怎么停的：打断了、出错了，这两样记录里都不写。回 `{text}`：出错的原话，打断的是空的；
 * 都不是的是 null。
 */
function stopped(screen) {
  const rows = screen.lines.map((line) => line.text.trimEnd());
  const found = box(rows, screen.cols);
  if (!found) return null;
  let row = found.top - 1;
  while (row >= 0 && rows[row] === "") row--;
  if (row < 0) return null;
  if (INTERRUPTED.test(rows[row])) return { text: "" };
  // `⚠ agent executor error: …`，折成几行，末尾是错误号
  if (!/^Error ID: /.test(rows[row])) return null;
  const id = rows[row];
  let text = "";
  while (--row >= 0 && rows[row] !== "") {
    text = rows[row] + (text === "" || /[-/]$/.test(rows[row]) ? "" : " ") + text;
    if (text.startsWith("⚠ ")) return { text: text.slice(2), id };
  }
  return null;
}

module.exports = { stopped, view };
