// 认画面：一屏字 → 现在是哪种界面。纯函数，样本在 samples/ 里。
//
// Antigravity CLI 的界面（1.6.4、1.6.7）从下往上：状态行（左边 `? for shortcuts`、`esc to cancel`，右边
// `auto · Gemini Neon · low`，「每次询问」时没有前面的模式）、横线、输入框（`> ` 开头，续行缩进两格）、横线。
// 横线和窗口一样宽；对话里分隔用的短一截。干活时输入框上面有转圈的一行（`⣾ Generating...`）。
//
// 补全菜单、`/model` 这些面板画在输入框和状态行中间；要人批准、问人时整个输入框换成
// `Command`、`Question` 这样的标题、横线、内容、按键提示。按键提示里的词，1.6.4 首字母大写，1.6.7 全是小写：都不分大小写地认。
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
const ATTACHED = /^\s*▸ 📎 (\d+) media attached\s+\(/;
const LEFT = /^(\? for shortcuts|esc to cancel|activated bash mode|press ↑ to edit queued)/;
const INTERRUPTED = /^\s*⎿\s+Interrupted · /;
const BANNER = /Antigravity CLI \d+\.\d+/;
// 问人的那些框最底下的按键提示，补全菜单、子代理的一页的不是
const ASKING = /^\s*(↑\/↓ Navigate\b(?!.*\btab Complete$)(?! · [\d/]+ select · )|enter Submit\b.* · esc Back\b)/i;
// 状态行右边的几个子代理、几个在等人
const CROWD = /^(?:(?:⚑ \d+ needs? you|\d+ subagents?|\/agents|alt\+\[ agents)(?: · |$))+$/;
// 打开了要批准的那个子代理的一页，最底下的按键提示：1.6.4 写 `/ select`，1.6.7 写 `1/2 select`
const CHOOSING = /^\s*↑\/↓ Navigate · [\d/]+ select · enter confirm\b/i;
// 只有几个选项的一屏（信任目录、选登录方式）最底下的按键提示
const MENU = /^\s*↑\/↓ Navigate · enter (Confirm|Select|Continue)$/i;
// 面板最底下的按键提示（窄了会折行）
const KEYS = /^\s*Keyboard: |^\s*↑\/↓ Scroll\b|\besc (close|cancel|exit|go back|back|clear)\b/i;
// 要运行命令的那个框的按键提示
const COMMAND = /· (tab Amend|ctrl\+g )/i;
// 按键提示最多折成几行
const WRAPPED = 5;
// 转圈那行离输入框最多隔几行；下面列着步骤的最多隔几行（七步、头尾各省略一行，窄了会折）
const NEAR = 6;
const LISTED = 16;
// 别的框横线下面头一行的样子
const OPENING = /^Question\b|^\S.*  (\+\d+|-\d+)/;
// 看不到标题下面那条横线时，窗口至少这么高才照「Requesting permission for:」认：矮的窗口里，这一行可能是选项里照抄的命令
const COPIED = 20;
// 命令多于四行的收起来，写着藏了几行
const HIDES = /^\s*⋯ \(\d+ lines? hidden\)$/;
// 子代理要批准的那一段，标题最多折成这么多行
const TITLE = 5;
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

/**
 * 最底下的按键提示（`last`：它的最后一行）从第几行起、写着什么。窄了 1.6.4 截掉后面的，1.6.7 折成几行：接成一行。认不出
 * 开头的就是 `last` 那一行。
 */
function hinted(rows, last) {
  let from = last;
  for (let row = last; row >= 0 && row > last - WRAPPED && rows[row] !== ""; row--) {
    if (!/^\s*(↑\/↓ Navigate|enter Submit)\b/i.test(rows[row])) continue;
    from = row;
    break;
  }
  return { from, hint: joined(rows.slice(from, last + 1)) };
}

/** 折成几行的按键提示接成一行。 */
function joined(rows) {
  return rows.map((row) => row.trim().replace(/\s*·$/, "")).join(" · ");
}

/** 第 `top` 行以上都不依据（对话在往上滚）。 */
function above(top) {
  return top > 0 ? [[0, top - 1]] : [];
}

/**
 * 状态行：左边写着什么（`? for shortcuts`），右边的模型、思考深度、权限模式。不是状态行是 null。窄了先省掉右边，
 * 有提问时右边再多几段（`⚑ 1 needs you`），再窄只剩这几段。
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
  if (!known && !deep && !CROWD.test(chunks.at(-1) ?? "")) return null;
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
  const below = heading.trim().startsWith("└ ");
  const shown = heading.trim().replace(/^└ /, "").split(/\s{2,}/)[0].slice(0, 80);
  const [panel, ...others] = panels(shown, rows);
  // 人用命令、按键打开的：`/usage`（挂在输入框下面）、`/model`、`/effort`、`/config`、`/resume`、`/rewind`
  const opened = below || !!panel || /^(Settings|Conversations|Set Effort|Rewind Conversation\b.*)$/.test(shown);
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
      ...(opened ? { opened } : {}),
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

/** 命令照宽度折开了，一行放得下 `room` 个字：下一行头一个词放得下的是它自己换的行，放不下的接回去。 */
function unfold(rows, room) {
  const body = [];
  let last = 0;
  for (const text of rows) {
    if (body.length === 0) body.push(text.trimStart());
    else if (text === "" || last + 1 + text.split(" ")[0].length <= room) body.push(text);
    else body.push(last >= room ? body.pop() + text : rejoin(body.pop(), text));
    last = text.length;
  }
  return body;
}

/** 去掉头尾的空行。 */
function within(rows) {
  const from = rows.findIndex((text) => text !== "");
  return from < 0 ? [] : rows.slice(from, rows.findLastIndex((text) => text !== "") + 1);
}

/**
 * 批准框的选项。「以后不再问」「一直拒绝」的几项照抄着命令开头的八十来个字，原样换行、空行也在，里面还可能有和选项长得一样的
 * 行：每个号只有一行、从 1 挨着往下排的才认，不然点「拒绝」可能按成批准。回 `{from, options}`，分不清是 null。
 */
function listed(rows, start, end) {
  const options = [];
  let from = 0;
  for (let row = start; row <= end; row++) {
    const found = OPTION.exec(rows[row]);
    if (found) {
      if (Number(found[2]) !== options.length + 1) return null;
      if (options.length === 0) from = row;
      options.push({ number: Number(found[2]), pointed: found[1] !== " ", box: found[3], label: found[4].trim() });
    } else if (options.length > 0 && rows[row] !== "") options.at(-1).label = rejoin(options.at(-1).label, rows[row].trim());
  }
  return { from, options };
}

/** 批准框里的命令：本来的每一行前面多三个空格，照宽度折下来的几截顶格。一截放得下 `room` 个字，占满的是从词中间断开的。 */
function commandOf(rows, room) {
  const body = [];
  let last = 0;
  for (const text of rows) {
    if (text === "" || text.startsWith("   ") || body.length === 0) body.push(text.replace(/^ {3}/, ""));
    else body.push(body.pop() + (last < room ? " " : "") + text);
    last = text.length;
  }
  return body;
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
  const hides = inside.findIndex((text) => HIDES.test(text));
  let body = about === "edit" ? inside : unfold(inside, cols - 6);
  // 全文照记录里的
  if (about === "command") body = hides < 0 ? commandOf(inside, cols - 6) : [...commandOf(inside.slice(0, hides), cols - 6), "…", ...commandOf(inside.slice(hides + 1), cols - 6)];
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

/** 有个框要人答，只能到终端答：看不全、认不准。 */
function unclear(title, foot, choices = [{ id: "cancel", kind: "cancel", label: "", key: "esc" }]) {
  return {
    noise: [],
    screen: "terminal",
    busy: "no",
    can_send: false,
    draft: { state: "unknown" },
    ask: { state: "present", mark: mark(["dialog", title]), kind: "dialog", title, complete: true, ...(choices.length > 0 ? { choices } : {}) },
    ...(foot ? { status: foot.status } : {}),
  };
}

/** 比屏幕高：程序只画最下面一屏，上面的在往回翻的记录里也没有。它改大小时整个重画，临时改高就看得全。 */
const short = (title, foot, choices) => ({ ...unclear(title, foot, choices), folded: true, stretch: true });

/** 一个子代理要批准的事出成的提问。`tool` 是工具名，`who` 是哪个子代理。 */
function agentAsk(top, foot, { tool, who, body, choices }) {
  return {
    noise: above(top),
    screen: "ask",
    busy: "no",
    can_send: false,
    draft: { state: "unknown" },
    ask: { state: "present", mark: mark(["agent", tool, who, ...body, "\u0001", ...choices.map((one) => one.label)]), kind: "approve", title: tool, detail: who, body, complete: true, ...(tool === "Bash" ? { about: "command" } : {}), ...(body.length > 1 ? { guess: true } : {}), choices },
    ...(foot ? { status: foot.status } : {}),
  };
}

/**
 * 子代理要批准，主代理停在输入框上，写在输入框上面：` ┃ self: Ping Runner needs approval for Bash`，一条横线，空一行是要
 * 做的事，末尾 ` ┃ ctrl+k approve · alt+j manage`。`box` 是输入框上面那条横线。
 */
function blocked(rows, box, cols, foot) {
  if (!/^ ┃ ctrl\+k approve\b/.test(rows[box - 1] ?? "")) return null;
  // 从下往上连着的这一段。要做的事里也会有「needs approval for」、横线：只认最上面的
  let top = box - 1;
  while (top > 0 && rows[top - 1].startsWith(" ┃")) top--;
  const inside = rows.slice(top, box - 1).map((text) => text.replace(/^ ┃ ?/, ""));
  const line = inside.slice(0, TITLE).findIndex((text) => /^─+$/.test(text));
  const [, who, tool] = /^(.+?) needs approval for (.+)$/.exec(inside.slice(0, Math.max(line, 0)).join(" ")) ?? [];
  // 按 Esc 不是答它
  if (!tool) return short("Approval Required", foot, []);
  const choices = [
    { id: "allow", kind: "allow", label: "approve", key: "ctrl+k" },
    { id: "manage", kind: "other", label: "manage", key: "alt+j" },
  ];
  return agentAsk(top, foot, { tool, who, body: unfold(within(inside.slice(line + 1)), cols - 6), choices });
}

/** 子代理的一页（`all` 到按键提示为止）：是哪个子代理、提示上面的几行、提示。窗口窄时提示折成几行，接成一行。 */
function paged(all) {
  const who = /^\s*main › (.*)$/.exec(all[0] ?? "")?.[1];
  const from = all.findLastIndex((text) => /^\s*↑\/↓ (navigate|scroll)\b/i.test(text));
  if (who === undefined || from < 0 || all.length - from > 4) return null;
  return { who, rows: all.slice(0, from), hint: joined(all.slice(from)) };
}

/**
 * 打开了要批准的那个子代理的一页：`⚠ Approval Required`、`> Bash`、要做的事、编了号的选项，一条横线，再下面是它做过的
 * （`Trajectory — …`）。`all` 到按键提示那一行为止。
 */
function managed(all, cols, foot) {
  const { who, rows, hint } = paged(all) ?? {};
  if (!hint || !CHOOSING.test(hint)) return null;
  // 一页放不下，选项可能还在下面：`(1–29 of 79 lines)`
  const part = /^\s*\((\d+)–(\d+) of (\d+) lines\)$/.exec(rows.at(-1))?.map(Number);
  if (part) {
    const more = part[3] - (part[2] - part[1] + 1);
    if (more <= 0) return null;
    return { ...unclear(`main › ${who}`, foot), above: more };
  }
  // 要做的事里也会有编了号的几行、这样的标题：标题只能有一处，选项只认最下面挨着横线的几行
  const only = (from, is) => {
    const found = rows.flatMap((text, at) => (at >= from && is(text.trimStart()) ? [at] : []));
    return found.length === 1 ? found[0] : -1;
  };
  const from = only(0, (text) => text === "⚠ Approval Required");
  const tool = /^\s*> (\S.*)$/.exec(rows[from + 1] ?? "")?.[1];
  let end = only(from, (text) => text.startsWith("Trajectory — ")) - 1;
  if (from < 0 || !tool || end < 0) return null;
  while (rows[end] === "") end--;
  if (!/^\s*─+$/.test(rows[end])) return null;
  const inside = within(rows.slice(from + 2, end).map((text) => (text.startsWith("      ") ? text.slice(6) : text.trimStart())));
  const options = [];
  while (options[0]?.number !== 1) {
    const [, pointer, number, , label] = OPTION.exec(inside.at(-1 - options.length) ?? "") ?? [];
    if (!label) return null;
    options.unshift({ number: Number(number), pointed: pointer !== " ", label: label.trim() });
  }
  if (options.length < 2 || options.some((one, at) => one.number !== at + 1) || options.filter((one) => one.pointed).length !== 1) return null;
  const choices = options.map(({ number, pointed, label }) => {
    const kind = meaning(label);
    return { id: `${kind}${number}`, kind, label, key: String(number), ...(pointed ? { selected: true } : {}) };
  });
  const body = unfold(within(inside.slice(0, -options.length)), cols - 10);
  return agentAsk(0, foot, { tool, who, body, choices: [...choices, { id: "cancel", kind: "cancel", label: "", key: "esc" }] });
}

/** 一个子代理做到哪了的一页（批准完了还留在上面）：只给人看，盖着输入框。 */
function watched(all, foot) {
  const { rows, hint } = paged(all) ?? {};
  if (!hint?.endsWith(" · esc back")) return null;
  return { noise: above(rows.length), screen: "terminal", busy: "unknown", can_send: false, draft: { state: "unknown" }, ask: { state: "none" }, leave: "esc", ...(foot ? { status: foot.status } : {}), hint };
}

/**
 * 满意度调查（`How's the CLI experience so far? …`、`[1] Good  [2] Fine  [3] Bad  [0] Skip`）：换掉了输入框，
 * 不替人评分，要用输入框时按 0 跳过。
 */
function surveyed(rows, foot) {
  const options = rows[rows.length - 1];
  if (!/^\s*\[1\] .*\[0\] Skip$/.test(options)) return null;
  return { noise: above(rows.length - 1), screen: "terminal", busy: "unknown", can_send: false, draft: { state: "unknown" }, ask: { state: "none" }, leave: "0", ...(foot ? { status: foot.status } : {}), hint: options.trim() };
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
    // 自己写的那一项要另开一屏；多选的写完连同勾上的一起交
    const write = /^Write-in\b/.test(label) && ticked === undefined;
    if (write) own = pointed;
    choices.push({ id: `o${number}`, kind: "other", label, ...(pointed ? { selected: true } : {}), ...(ticked && ticked !== " " ? { checked: true } : {}), ...(write ? { write } : {}) });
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

/** 要人确认、问人的那一屏：`keys` 是按键提示从哪一行起、写着什么。不是的是 null。 */
function asked(rows, cols, keys, foot) {
  let end = keys.from - 1;
  while (end >= 0 && rows[end] === "") end--;
  if (!rows.slice(0, end + 1).some((text) => OPTION.test(text) || /^\s*Your answer:/.test(text))) return null;
  // 是哪种框照按键提示认：它在最底下，命令里的字到不了
  const command = COMMAND.test(keys.hint);
  // 标题和它下面的横线
  let rule = end;
  while (rule >= 0 && !(rows[rule].length >= cols && /^─+$/.test(rows[rule]))) rule--;
  let start = rule + 1;
  while (start < end && rows[start] === "") start++;
  const opening = command ? rows[start] === "Requesting permission for:" : OPENING.test(rows[start]);
  const named = command ? "Command" : "Antigravity CLI";
  // 看不到横线的只差标题
  const known = rule >= 0 ? opening || (!command && rule > 0) : opening && rows.length >= COPIED;
  if (!known) return short(named, foot);
  const title = rule > 0 ? rows[rule - 1].trim() : "";
  let answer = -1;
  for (let row = end; row >= start; row--) if (/^\s*Your answer:/.test(rows[row])) answer = row;
  let ask;
  if (answer >= 0) ask = writing(rows.slice(0, end + 1), { start, from: answer });
  else {
    const questions = !command && /^Question\b/.test(title || rows[start]);
    const found = questions ? numbered(rows, end) : listed(rows, start, end);
    // 命令里有和选项长得一样的行：分不清
    if (!found) return unclear(named, foot);
    if (found.from <= start || found.options.length < 2 || found.options.filter((one) => one.pointed).length !== 1) return null;
    const what = { title, start, ...found };
    ask = questions ? question(rows, what) : approve(rows, cols, what);
  }
  if (command && ask.about !== "command") return unclear(named, foot);
  const names = ask.choices.filter((choice) => choice.kind !== "text").map((choice) => choice.label);
  return {
    noise: above(rule - 1),
    screen: "ask",
    busy: "no",
    can_send: false,
    draft: { state: "unknown" },
    ask: { state: "present", mark: mark([ask.kind, answer >= 0 ? "text" : "", ask.title, ask.detail ?? "", ...(ask.body ?? []), "\u0001", ...names]), ...ask },
    ...(foot ? { status: foot.status } : {}),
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

/**
 * 旁问（`/btw`）画在输入框上面，左边一道竖线；开着时回车是关掉它，发不了话。`rows`：输入框以上的几行，`seen`：照没有
 * 它认的。
 *
 *    ┃ /btw 刚才用的是哪个函数？
 *    ┃
 *    ┃   用的是 bucket()。
 *    ┃ Enter/Esc to dismiss
 */
function aside(rows, seen) {
  const barred = (row) => /^\s*┃/.test(rows[row] ?? "");
  const text = (row) => rows[row].replace(/^\s*┃+/, "").trim();
  let end = rows.length - 1;
  while (end >= 0 && rows[end] === "") end--;
  if (!barred(end)) return seen;
  let top = end;
  while (barred(top - 1)) top--;
  if (!text(top).startsWith("/btw")) return seen;
  let head = top;
  while (head < end && text(head) !== "") head++;
  const keys = text(end);
  const busy = keys.includes("Working...");
  const inside = [];
  for (let row = head; row < end; row++) if (text(row) !== "") inside.push(row);
  if (head === end || !(busy || (keys.includes("to dismiss") && inside.length > 0))) return seen;
  let ask = "";
  for (let row = top; row < head; row++) ask += (ask && " ") + text(row);
  const { push, progress, only_subtasks, ...rest } = seen;
  return {
    ...rest,
    ...(push ? { push } : {}),
    ...(progress ? { progress } : {}),
    ...(only_subtasks ? { only_subtasks } : {}),
    screen: "terminal",
    can_send: false,
    draft: { state: "unknown" },
    hint: "终端里开着旁问",
    leave: "esc",
    aside: {
      ask: ask.replace(/^\/btw/, "").trim(),
      ...(busy ? { busy } : { rows: [inside[0], inside.at(-1)] }),
      left: 5,
      ...(keys.includes("to scroll") ? { folded: true } : {}),
      ...(keys.includes("(truncated)") ? { expand: "tab" } : {}),
    },
    noise: [...above(top), ...seen.noise.filter(([from]) => from > end)],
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

  const keys = hinted(rows, last);
  if (ASKING.test(keys.hint)) {
    const found = asked(rows, screen.cols, keys, foot);
    if (found) return found;
  }

  if (MENU.test(keys.hint)) {
    const found = picking(rows, keys.from, foot);
    if (found) return found;
  }

  const found = box(rows.slice(0, end), screen.cols);
  if (found) {
    const { top, bottom } = found;
    const under = rows.slice(bottom + 1, last + 1);
    const menu = /\btab Complete$/i.test(rows[last]);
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
    const below = !menu && last > bottom ? [[bottom + 1, last]] : [];
    const waits = blocked(rows, top, screen.cols, foot);
    // 输入框下面写着它等了几秒
    if (waits) return { ...waits, noise: [...waits.noise, ...below] };
    // 排着的话列在输入框上面（`▸ …`），转圈的在它们上面
    let queue = top;
    for (let row = top - 1; row >= 0 && rows[row]; row--) if (/^▸ (?!📎)/u.test(rows[row])) queue = row;
    const push = /\(([a-z0-9+]+?)tosendimmediately\)$/.exec(rows.slice(queue, top).join("").replace(/\s+/g, ""))?.[1];
    // 模型列了步骤的，转圈那行下面还隔着清单，紧挨着往下排
    let spinning = null;
    for (let row = queue - 1; row >= 0 && !spinning; row--) {
      const far = queue - 1 - row;
      if (far >= LISTED || (far >= NEAR && rows[row] === "")) break;
      spinning = SPINNER.exec(rows[row]);
    }
    // 框里有字时左边是空的，只看得到转圈。排着话的，手上的活没完
    const own = Boolean(spinning) || (!menu && /^(esc to cancel$|press ↑ to edit queued)/.test(foot?.left ?? ""));
    const busy = own || helping;
    const compact = /^Compacting conversation/.test(spinning?.[1] ?? "");
    const secs = compact ? secondsOf(/\(([^)]*)/.exec(spinning[1])?.[1] ?? "") : undefined;
    return aside(rows.slice(0, top), {
      noise: [...above(top), ...below],
      screen: "input",
      busy: busy ? "yes" : "no",
      // 这时按 Esc 停不了它们，按两下还会打开回退面板
      ...(busy && !own ? { only_subtasks: true } : {}),
      // 干活时也收：排着，这一步做完交给模型
      can_send: true,
      draft: draftOf(lines, rows, top, bottom),
      ...(push ? { push } : {}),
      ...(busy ? { progress: { ...(secs === undefined ? {} : { secs }), why: compact ? "compact" : "work" } } : {}),
      ask: { state: "none" },
      status: foot?.status ?? {},
    });
  }

  if (KEYS.test(rows[last])) {
    const shown = rows.slice(0, last + 1);
    return managed(shown, screen.cols, foot) ?? watched(shown, foot) ?? dialog(-1, shown, foot);
  }
  const survey = surveyed(rows.slice(0, last + 1), foot);
  if (survey) return survey;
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
