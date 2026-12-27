"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { modelsOf, requests } = require("./main.js");

test("列设置里配的各家模型，重复的、没有编号的不列", () => {
  const models = modelsOf({
    modelProviders: {
      openai: [{ id: "acme-coder", name: "[Plan] acme-coder", envKey: "K" }, { id: "acme-max" }],
      anthropic: [{ id: "acme-coder" }, { name: "没有编号的" }],
    },
    model: { name: "acme-coder" },
  });
  assert.deepEqual(
    models.map(({ id, name }) => [id, name]),
    [
      ["acme-coder", "[Plan] acme-coder"],
      ["acme-max", "acme-max"],
    ],
  );
  assert.deepEqual(modelsOf({ model: { name: "coder-model" } }), []);
});

test("没有设置文件的是空的，写坏了的报错", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-"));
  const caps = () => requests.caps({ ctx: { home } }).models;
  assert.deepEqual(caps(), []);
  fs.mkdirSync(path.join(home, ".qwen"));
  fs.writeFileSync(path.join(home, ".qwen", "settings.json"), "not json");
  assert.throws(caps);
  fs.rmSync(home, { recursive: true });
});
