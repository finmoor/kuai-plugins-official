// 提示词：标题栏里的一个页面管增删改；会话菜单里的「插入提示词…」、对话输入框里的 `/prompt 名称` 插进输入框，不发送；
// 消息菜单里的「存为提示词…」；快速打开里的「打开提示词」。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { askUser, codes, dataDir, fail, load, log, pages, save, serve } = require("./kuai.js");
const { MOST, Prompts, blanks, fill, literal } = require("./prompts.js");

const PAGE = "prompts/prompts";
const FILE = "prompts.json";

/** 存着的提示词。读得出、却不是一个列表的，和坏了的一样：改名成 `.broken` 留着，用上一份。 */
function stored() {
  const file = path.join(dataDir(), FILE);
  for (;;) {
    const items = load(FILE, []);
    if (Array.isArray(items)) return items;
    log(`${file} 已损坏，改名为 ${FILE}.broken：不是一个列表`);
    fs.renameSync(file, `${file}.broken`);
    if (fs.existsSync(`${file}.bak`)) fs.renameSync(`${file}.bak`, file);
  }
}

const prompts = new Prompts(stored());
let kept = JSON.stringify(prompts.items);

/** 存下。存不了的退回原来的样子：报了错的不能过一会儿又冒出来。 */
function store() {
  try {
    save(FILE, prompts.items);
    kept = JSON.stringify(prompts.items);
  } catch (err) {
    prompts.items = JSON.parse(kept);
    throw err;
  }
}

const english = (by) => by?.lang === "en";
const line = (text) => text.replace(/\s+/g, " ").trim();

function known(id) {
  const one = prompts.find(id);
  if (!one) throw fail("此提示词已被删除", { code: codes.MISSING, en: "This prompt has been deleted" });
  return one;
}

/** 问名称和内容，存下。`was` 是先填上的，有 `id` 的是修改。名称和别的一样的写在那一格，接着改。 */
async function edit(by, title, was) {
  const en = english(by);
  let values = { name: was.name ?? "", text: was.text ?? "" };
  let errors = {};
  for (;;) {
    values = await askUser(by, {
      title,
      fields: [
        { id: "name", label: en ? "Name" : "名称", required: true },
        {
          id: "text",
          label: en ? "Prompt" : "内容",
          required: true,
          multiline: true,
          hint: en
            ? "Write {{name}} or {{name=default}} for the parts to fill in before inserting, and \\{{ for a literal {{."
            : "插入前要填写的部分写成 {{名称}} 或 {{名称=默认值}}；{{ 要原样保留的，写成 \\{{。",
        },
      ],
      values,
      errors,
      confirm: en ? "Save" : "保存",
    });
    errors = {};
    if (prompts.taken(values.name, was.id)) errors.name = en ? "Another prompt has this name" : "已有同名的提示词";
    if (blanks(values.text).length > MOST) errors.text = en ? `No more than ${MOST} parts to fill in` : `要填写的部分最多 ${MOST} 处`;
    if (!Object.keys(errors).length) break;
  }
  prompts.put({ ...values, id: was.id });
  store();
}

const board = pages({
  prompts: {
    show(view) {
      const en = english(view.by);
      const all = prompts.sorted();
      return {
        buttons: [{ id: "add", text: en ? "Add prompt…" : "添加提示词…", style: "primary" }],
        blocks: all.length
          ? [
              {
                kind: "table",
                columns: [{ name: en ? "Name" : "名称" }, { name: en ? "Prompt" : "内容" }, { name: en ? "Uses" : "使用次数", align: "right" }],
                rows: all.map((one) => ({
                  id: one.id,
                  cells: [one.name, [...line(one.text)].slice(0, 200).join(""), String(one.used)],
                  buttons: [
                    { id: "copy", text: en ? "Copy" : "复制" },
                    { id: "edit", text: en ? "Edit…" : "修改…" },
                    {
                      id: "drop",
                      text: en ? "Delete" : "删除",
                      confirm: {
                        title: en ? `Delete “${one.name}”?` : `删除「${one.name}」？`,
                        text: en ? "This cannot be undone." : "此操作无法撤销。",
                        button: en ? "Delete" : "删除",
                      },
                    },
                  ],
                })),
              },
            ]
          : [
              {
                kind: "text",
                text: en
                  ? "No prompts. Once added, insert them from a session's menu or type `/prompt` in the input box of a chat."
                  : "暂无提示词。添加后，可在会话的菜单中插入，或在对话的输入框中输入 `/prompt`。",
              },
            ],
      };
    },
    actions: {
      add: ({ by }) => edit(by, english(by) ? "Add prompt" : "添加提示词", {}),
      edit: ({ item, by }) => edit(by, english(by) ? "Edit prompt" : "修改提示词", known(item)),
      copy: ({ item }) => ({ copy: known(item).text }),
      drop: ({ item }) => {
        prompts.remove(item);
        store();
      },
    },
  },
});

/** 用哪个：后面写了名称、只对得上一个的不用问。 */
/** 插入时挑哪个，最后一项去页面；提示词的编号没有叫这个的 */
const MANAGE = "manage";

/** 用哪个；选了「管理提示词…」的是 null。 */
async function pick(target, by) {
  const en = english(by);
  const found = target.kind === "input" && target.text ? prompts.match(target.text) : [];
  if (found.length === 1) return found[0];
  const all = found.length ? found : prompts.sorted();
  const { id } = await askUser(by, {
    title: en ? "Insert prompt" : "插入提示词",
    text: target.text && !found.length ? (en ? `No prompt matches “${target.text}”.` : `没有名称含「${target.text}」的提示词。`) : "",
    fields: [{ id: "id", label: en ? "Prompt" : "提示词", kind: "choice", options: [...all.map((one) => one.id), MANAGE], option_names: [...all.map((one) => one.name), en ? "Manage prompts…" : "管理提示词…"], required: true }],
    values: { id: all[0].id },
    confirm: en ? "Insert" : "插入",
  });
  return id === MANAGE ? null : known(id);
}

async function insert({ target, by }) {
  const en = english(by);
  if (!prompts.items.length) return { open: { page: PAGE }, message: en ? "Add a prompt first" : "请先添加提示词" };
  const one = await pick(target, by);
  if (!one) return { open: { page: PAGE } };
  const asked = blanks(one.text);
  const filled = asked.length
    ? await askUser(by, {
        title: one.name,
        fields: asked.map(({ name }, at) => ({ id: `v${at}`, label: name })),
        values: Object.fromEntries(asked.map(({ value }, at) => [`v${at}`, value])),
        confirm: en ? "Insert" : "插入",
      })
    : {};
  const text = fill(one.text, Object.fromEntries(asked.map(({ name }, at) => [name, filled[`v${at}`] ?? ""])));
  one.used += 1;
  try {
    store();
  } catch (err) {
    // 次数存不下的照样插入
    log(err.message);
  }
  await board.refresh();
  return { insert: { text } };
}

async function keep({ target, by }) {
  const en = english(by);
  if (target.cut) throw fail("此消息过长，无法存为提示词", { en: "This message is too long to save as a prompt" });
  await edit(by, en ? "Save as prompt" : "存为提示词", { text: literal(target.text) });
  await board.refresh();
  return { message: en ? "Prompt saved" : "已存为提示词" };
}

const commands = { insert, save: keep, open: () => ({ open: { page: PAGE } }) };
serve({ ...board.methods, "command.run": (asked) => commands[asked.command](asked) }, { on: board.on });
