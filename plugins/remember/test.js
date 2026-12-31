// node --test plugins/remember/test.js
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { aboutOf, nameOf } = require("./main.js");

test("说明取头一行有字的，去掉 Markdown 的记号，不超过 120 字", () => {
  assert.equal(aboutOf("\n## 发版前先跑测试\n\n再打标签"), "发版前先跑测试");
  assert.equal(aboutOf("- 用 ninja 构建"), "用 ninja 构建");
  assert.equal([...aboutOf("字".repeat(200))].length, 120);
});

test("名称只用 a-z、0-9 和 -，取不出来的按时间起", () => {
  assert.equal(nameOf("Use Ninja, not make"), "use-ninja-not-make");
  assert.equal(nameOf("发版前先跑测试", new Date("2026-12-31T01:02:03Z")), "note-20261231010203");
  assert.match(nameOf("a ".repeat(60)), /^[a-z0-9][a-z0-9-]{0,39}$/);
});
