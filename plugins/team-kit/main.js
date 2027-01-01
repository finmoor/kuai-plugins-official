// 团队目录、团队规范：都在文档目录里，由团队自己维护。catalog.json 列出团队用的技能和 MCP 服务（plugins/docs/catalog.md），
// rules.md 是每个 AI 会话开头都要知道的（plugins/docs/context.md）。没有这两个文件的什么都不给。
"use strict";
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { codes, fail, serve, settings } = require("./kuai.js");

/** 文档目录里的一个文件；没有的是空的。 */
async function read(name) {
  const dir = (settings.dir ?? "").trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (!dir) return "";
  try {
    return (await fs.readFile(path.join(dir, name), "utf8")).replace(/^\uFEFF/, "");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

async function listed(kind) {
  const text = await read("catalog.json");
  if (!text) return [];
  try {
    const all = JSON.parse(text)[kind === "skill" ? "skills" : "servers"] ?? [];
    if (Array.isArray(all)) return all;
  } catch {}
  throw fail("catalog.json 的格式不正确", { code: codes.BROKEN, en: "catalog.json is not in the expected format" });
}

serve({
  async "catalog.search"({ kind, query = "", next, limit }) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const all = (await listed(kind)).filter((one) => {
      const text = `${one.name} ${one.about ?? ""}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    const from = Number(next ?? 0);
    const to = from + limit;
    return { items: all.slice(from, to), next: to < all.length ? String(to) : "" };
  },
  async "context.open"() {
    return { text: await read("rules.md") };
  },
});
