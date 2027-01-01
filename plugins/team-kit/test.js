// node --test plugins/team-kit/test.js
"use strict";
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const test = require("node:test");

function start(dir) {
  const child = spawn(process.execPath, [path.join(__dirname, "docs-mcp.js")], {
    env: { ...process.env, TEAM_DOCS: dir },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
  });
  let id = 0;
  const call = (method, params) =>
    new Promise((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const use = async (name, args) => {
    const { result } = await call("tools/call", { name, arguments: args });
    return [result.isError ?? false, result.content[0].text];
  };
  return { call, use, end: () => child.stdin.end() };
}

test("检索、读文档，出不了目录", async (t) => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "team-kit-"));
  const dir = path.join(top, "docs");
  fs.mkdirSync(path.join(dir, "ops", ".hidden"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ops", "deploy.md"), "# 部署步骤\r\n\r\n先打标签，再运行 release\r\n回滚见下\r\n");
  fs.writeFileSync(path.join(dir, "readme.md"), "release 说明\n");
  fs.writeFileSync(path.join(dir, "ops", ".hidden", "a.md"), "release 部署");
  fs.writeFileSync(path.join(dir, "key.pem"), "release 部署");
  fs.writeFileSync(path.join(top, "secret.md"), "机密");
  const one = start(dir);
  t.after(() => (one.end(), fs.rmSync(top, { recursive: true, force: true })));

  const hello = await one.call("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(hello.result.protocolVersion, "2025-03-26");
  assert.deepEqual((await one.call("tools/list")).result.tools.map((tool) => tool.name), ["search_docs", "read_doc"]);
  assert.equal((await one.call("resources/list")).error.code, -32601);

  const [, found] = await one.use("search_docs", { query: "Release 部署" });
  assert.equal(found, "ops/deploy.md\n  1: # 部署步骤\n  3: 先打标签，再运行 release\nreadme.md\n  1: release 说明");
  assert.match((await one.use("search_docs", { query: "release", limit: 1 }))[1], /1 more files match$/);
  assert.deepEqual(await one.use("search_docs", { query: "没有的" }), [false, "No matches"]);

  assert.deepEqual(await one.use("read_doc", { path: "ops/deploy.md", from: 3, lines: 1 }), [
    false,
    "先打标签，再运行 release\n\n[lines 3-3 of 5]",
  ]);
  for (const bad of ["../secret.md", path.join(top, "secret.md"), "key.pem", "none.md", ""]) {
    const [failed, said] = await one.use("read_doc", { path: bad });
    assert.ok(failed && said.startsWith("No such doc"), bad);
  }
});

test("目录没填、不存在的说得出", async (t) => {
  for (const [dir, said] of [["", /not set/], [path.join(os.tmpdir(), "team-kit-none"), /does not exist/]]) {
    const one = start(dir);
    t.after(one.end);
    const [failed, text] = await one.use("search_docs", { query: "a" });
    assert.ok(failed && said.test(text), text);
  }
});

/** 起插件，问一句。 */
async function ask(t, dir, method, params) {
  const child = spawn(process.execPath, [path.join(__dirname, "main.js")], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const say = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return JSON.parse((await lines.next()).value);
  };
  await say(1, "initialize", { protocol: 4, kuaid: "3.6.0", os: "linux", settings: dir ? { dir } : {} });
  const { result, error } = await say(2, method, params);
  return result ?? error;
}

test("团队目录、团队规范", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-kit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const search = (more) => ask(t, dir, "catalog.search", { catalog: "team", kind: "mcp", limit: 2, ...more });
  const open = { context: "rules", cwd: dir, program: "claude", how: "start", limit: 1000 };

  assert.deepEqual(await search(), { items: [], next: "" });
  assert.deepEqual(await ask(t, dir, "context.open", open), { text: "" });
  assert.deepEqual(await ask(t, "", "context.open", open), { text: "" });

  fs.writeFileSync(path.join(dir, "rules.md"), "\uFEFF提交说明用英文\n");
  assert.deepEqual(await ask(t, dir, "context.open", open), { text: "提交说明用英文\n" });

  const one = (name, about) => ({ name, about, server: { command: "x" } });
  const servers = [one("Team DB", "查库"), one("Tickets", "查工单"), one("Wiki")];
  fs.writeFileSync(path.join(dir, "catalog.json"), JSON.stringify({ servers }));
  const names = ({ items, next }) => [...items.map((item) => item.name), next];
  assert.deepEqual(names(await search()), ["Team DB", "Tickets", "2"]);
  assert.deepEqual(names(await search({ next: "2" })), ["Wiki", ""]);
  assert.deepEqual(names(await search({ query: "查 DB" })), ["Team DB", ""]);
  assert.deepEqual(await search({ kind: "skill" }), { items: [], next: "" });

  fs.writeFileSync(path.join(dir, "catalog.json"), "[");
  assert.equal((await search()).code, -32009);
});
