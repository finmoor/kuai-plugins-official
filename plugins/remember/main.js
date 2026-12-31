// 把一条消息记到项目记忆：先让人看一眼、改说明，再存。
"use strict";

const { askUser, codes, fail, memory, serve } = require("./kuai.js");

const ABOUT = 120;

/** 头一行有字的，去掉 Markdown 的记号，当说明。 */
function aboutOf(text) {
  const line = text.split("\n").map((one) => one.replace(/^[\s#>*-]+/, "").trim()).find(Boolean) ?? "";
  return [...line].slice(0, ABOUT).join("");
}

/** 名称只能是 a-z、0-9 和 -；中文的取不出来，按时间起一个。 */
function nameOf(text, now = new Date()) {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const made = words.join("-").slice(0, 40).replace(/-+$/, "");
  const stamp = now.toISOString().slice(0, 19).replace(/\D/g, "");
  return made.length > 3 ? made : `note-${stamp}`;
}

async function save({ target, by }) {
  const zh = (by?.lang ?? "zh").startsWith("zh");
  const say = (cn, en) => (zh ? cn : en);
  const text = (target.text ?? "").trim();
  // 用户自己说的，算他的要求，带上原话
  const mine = target.kind === "input" || target.role === "user";
  if (!text) throw fail("请在命令后写要记的内容", { en: "Write what to save after the command" });
  const about = aboutOf(text);
  const filled = await askUser(by, {
    title: say("记到项目记忆", "Save to Project Memory"),
    text,
    fields: [{ id: "about", label: say("说明", "Description"), required: true }],
    values: { about },
    confirm: say("保存", "Save"),
  });
  const note = {
    name: nameOf(filled.about),
    about: filled.about,
    kind: mine ? "feedback" : "project",
    text,
    quote: mine ? text : "",
  };
  for (let nth = 1; ; nth++) {
    try {
      const name = nth > 1 ? `${note.name}-${nth}` : note.name;
      await memory.save(target.path, { ...note, name });
      return { message: say("已记到项目记忆", "Saved to project memory") };
    } catch (err) {
      // 已经有同名的，换一个名字
      if (err.code !== codes.STALE || nth >= 9) throw err;
    }
  }
}

if (require.main === module) serve({ "command.run": save });
module.exports = { aboutOf, nameOf };
