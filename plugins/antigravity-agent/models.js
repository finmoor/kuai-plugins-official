// 模型的编号和名字。程序把思考深度写在模型的编号里（`gemini-4-neon-low`），画面和设置里写的是名字
// （`Gemini Neon (Low)`、`Gemini Neon · low`）：这里拆开、对上。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const THREE = ["low", "medium", "high"];
const FOUR = [...THREE, "xhigh"];

/** 1.6.4 列出来的。问不到时用它；问到过的（`models.json`）在它前面。 */
const BUILTIN = [
  { id: "gemini-4-neon", name: "Gemini Neon", efforts: FOUR },
  { id: "gemini-4-carbon", name: "Gemini Carbon", efforts: THREE },
  { id: "gemini-helium", name: "Gemini Helium", efforts: FOUR },
  { id: "gemini-4-hydrogen", name: "Gemini Hydrogen", efforts: FOUR },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [] },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", efforts: [] },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: THREE },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: THREE },
];

/** `gemini-4-neon-low` → `{model: "gemini-4-neon", effort: "low"}`；没写深度的 `effort` 是空的。 */
function split(id) {
  const at = id.lastIndexOf("-");
  const effort = id.slice(at + 1);
  return at > 0 && EFFORTS.includes(effort) ? { model: id.slice(0, at), effort } : { model: id, effort: "" };
}

/** `Gemini Neon (Low)` → `{name: "Gemini Neon", effort: "low"}`；括号里不是深度的（`Orchestrator (Neon)`）整个是名字。 */
function splitName(text) {
  const found = /^(.+?) \((\w+)\)$/.exec(text);
  const effort = found?.[2].toLowerCase();
  return EFFORTS.includes(effort) ? { name: found[1], effort } : { name: text, effort: "" };
}

/** 一档一个的清单（`agy models`）→ 一个模型一项，带着能选的几档。 */
function group(listed) {
  const found = new Map();
  for (const one of listed) {
    const { model, effort } = split(String(one.id ?? ""));
    if (model === "") continue;
    const known = found.get(model) ?? { id: model, name: splitName(String(one.name || model)).name, efforts: [] };
    if (effort) known.efforts.push(effort);
    found.set(model, known);
  }
  for (const one of found.values()) one.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  return [...found.values()];
}

/** 上次问到的存在插件的数据目录里：重起以后画面上的名字还对得上编号。 */
const store = () => process.env.KUAI_PLUGIN_DATA && path.join(process.env.KUAI_PLUGIN_DATA, "models.json");

function load() {
  try {
    const kept = JSON.parse(fs.readFileSync(store(), "utf8"));
    return Array.isArray(kept) ? kept.filter((one) => typeof one?.id === "string" && typeof one?.name === "string") : [];
  } catch {
    return [];
  }
}

let asked;

/** 知道的模型：问到过的，没问到过的是内置的那份。 */
function known() {
  asked ??= load();
  return asked.length > 0 ? asked : BUILTIN;
}

function learn(models) {
  if (models.length === 0 || JSON.stringify(models) === JSON.stringify(asked)) return;
  asked = models;
  try {
    if (store()) fs.writeFileSync(store(), JSON.stringify(models));
  } catch (err) {
    console.error(`存不下模型的名单：${err.message}`);
  }
}

/** 画面上的名字 → 编号。`plans` 是编排模式里做计划的那个模型。对不上的照画面上的字。 */
function idOf(name, plans = "") {
  const all = [...known(), ...BUILTIN];
  if (name === "Orchestrator") {
    const short = plans.split(" ").pop();
    const one = all.find((model) => model.name === `Orchestrator (${short})`) ?? all.find((model) => model.name.startsWith("Orchestrator"));
    return one.id;
  }
  return all.find((model) => model.name === name)?.id ?? name;
}

module.exports = { BUILTIN, EFFORTS, group, idOf, known, learn, split, splitName };
