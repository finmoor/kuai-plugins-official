// Qwen Code 能选哪些模型：读它的设置 `~/.qwen/settings.json` 里配的各家（`modelProviders`）。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { serve } = require("./kuai.js");

/** 设置里配的各个模型：`{"openai": [{"id": …, "name": …}], …}`。几家都有的只列一次。 */
function modelsOf(settings) {
  const found = new Map();
  for (const one of Object.values(settings?.modelProviders ?? {}).flat()) {
    const id = String(one?.id ?? "").trim();
    if (id && !found.has(id)) found.set(id, { id, name: String(one.name ?? "").trim() || id, efforts: [] });
  }
  return [...found.values()];
}

const requests = {
  // 没有设置、没配的只用它默认的，不列
  caps({ ctx }) {
    const file = path.join(ctx.home || os.homedir(), ".qwen", "settings.json");
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}";
    return { models: modelsOf(JSON.parse(text)), modes: [], commands: [] };
  },
};

if (require.main === module) serve(requests);

module.exports = { modelsOf, requests };
