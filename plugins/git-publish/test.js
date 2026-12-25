// node --test plugins/git-publish/test.js。真的创建合并请求由 Kuai 仓库的 crates/kuaid/tests/plugins/tasks.rs 测。
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { stand } = require("../../sdk/stand.js");
const { fill, head, last, titled, today } = require("./text.js");

test("提交说明：模板里的几样，回复取头几行；标题", () => {
  const now = new Date(2026, 11, 3);
  assert.equal(today(now), "2026-12-03");
  assert.equal(fill("{task}\\n\\n{reply}", { task: "更新依赖", reply: "## 结果\n\n- 更新了 3 个\n" }), "更新依赖\n\n## 结果\n\n- 更新了 3 个\n");
  assert.equal(fill("{task}\\n\\n{reply}", { task: "更新依赖" }), "更新依赖\n");
  assert.equal(fill("chore: {task} ({date}) {other}", { task: "$& {reply}" }, now), "chore: $& {reply} (2026-12-03) {other}\n");
  assert.equal(fill("{reply}", { task: "更新依赖", reply: " " }), "更新依赖\n");
  const long = Array.from({ length: 30 }, (_, n) => `第 ${n} 行`).join("\n");
  assert.ok(head(long).endsWith("第 9 行…") && head("字".repeat(2000)).length === 1001);
  // 只去掉了行尾空格、回车的不算截过
  assert.equal(head("做完了。  \r\n改了 a.txt \r\n"), "做完了。\n改了 a.txt");
  assert.equal(titled("", "更新依赖", now), "更新依赖 · 2026-12-03");
  assert.equal(titled(" 改版 ", "更新依赖", now), "改版");
});

test("git 没做成：挑要紧的一行", () => {
  const rejected = "To https://git.example.com/a.git\n ! [rejected]        topic -> topic (fetch first)\nerror: failed to push some refs to 'https://git.example.com/a.git'\nhint: Updates were rejected";
  assert.equal(last(rejected), "! [rejected]        topic -> topic (fetch first)");
  assert.equal(last("remote: ERROR: Permission denied\nfatal: Could not read from remote repository.\n"), "Permission denied");
  assert.equal(last("a\r\nb\r\n"), "b");
});

test("做不了的：不是仓库、没有远程、就在目标分支上；没有改动的跳过", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuai-publish-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => childProcess.execFileSync("git", ["-C", dir, "-c", "user.name=dev", "-c", "user.email=dev@example.com", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const one = stand([path.join(__dirname, "main.js")], { env: { GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
  await one.hello({ message: "{task}" });
  const publish = async (values = {}, more = {}) => {
    const run = { id: "r1", task: { id: "t1", name: "更新依赖" }, cwd: dir, repo: dir, reply: "", ...more };
    const answer = await one.call("step.run", { key: "s1", step: "publish", values: { draft: false, ...values }, when: "after", run, by: { lang: "zh-CN" } });
    return answer.result ?? answer.error.message;
  };
  assert.match(await publish(), /^不是 git 仓库/);
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one");
  assert.match(await publish(), /没有远程/);
  git("remote", "add", "origin", path.join(dir, "none.git"));
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.match(await publish(), /不能直接提交到 main/);
  git("checkout", "-q", "-b", "topic");
  assert.match(await publish({ target: "topic" }), /不能直接提交到 topic/);
  assert.deepEqual(await publish(), { skip: true, message: "没有改动" });
  assert.deepEqual(await publish({}, { base: git("rev-parse", "HEAD") }), { skip: true, message: "没有改动" });
  git("commit", "-q", "--allow-empty", "-m", "two");
  assert.match(await publish(), /none\.git|repository/);
  assert.ok(one.left("step.output").some(({ params }) => params.key === "s1" && params.text.startsWith("$ git push ")));

  // 主分支叫别的，本地没记着：问远程；问不到又没填的不动用户的改动
  git("checkout", "-q", "-b", "trunk", "main");
  git("update-ref", "-d", "refs/remotes/origin/main");
  fs.writeFileSync(path.join(dir, "mine.txt"), "1");
  assert.match(await publish(), /^无法确定 origin 的默认分支/);
  const far = path.join(dir, "far.git");
  childProcess.execFileSync("git", ["init", "-q", "--bare", "-b", "trunk", far]);
  git("remote", "set-url", "origin", far);
  git("push", "-q", "origin", "trunk");
  assert.match(await publish(), /^不能直接提交到 trunk/);
  assert.match(await publish({ target: "release" }), /^不能直接提交到 trunk/);
  assert.equal(git("status", "--porcelain", "mine.txt"), "?? mine.txt");
  await one.end();
});

/** 在 `topic` 分支上、有一处没提交的改动的仓库，和它的远程；`kuai` 成功退出，但什么都没说。 */
async function start(t, settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuai-publish-"));
  const [far, repo] = [path.join(dir, "far.git"), path.join(dir, "repo")];
  const git = (at, ...args) => childProcess.execFileSync("git", ["-C", at, "-c", "user.name=dev", "-c", "user.email=dev@example.com", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  git(dir, "init", "-q", "--bare", "-b", "main", far);
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "commit", "-q", "--allow-empty", "-m", "one");
  git(repo, "remote", "add", "origin", far);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  git(repo, "checkout", "-q", "-b", "topic");
  fs.writeFileSync(path.join(repo, "a.txt"), "1");
  const kuai = path.join(dir, process.platform === "win32" ? "kuai.cmd" : "kuai");
  fs.writeFileSync(kuai, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const who = { GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.com" };
  const one = stand([path.join(__dirname, "main.js")], { env: { ...who, KUAI_BIN: kuai } });
  t.after(async () => {
    await one.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await one.hello(settings);
  const publish = async () => {
    const run = { id: "r1", task: { id: "t1", name: "更新依赖" }, cwd: repo, repo, reply: "" };
    const answer = await one.call("step.run", { key: "s1", step: "publish", values: { draft: false }, when: "after", run, by: { lang: "zh-CN" } });
    return answer.result ?? answer.error.message;
  };
  return { publish, far: (...args) => git(far, ...args), git: (...args) => git(repo, ...args) };
}

test("有同名标签的分支照样推到同名的分支，照样认得出默认分支", async (t) => {
  const { publish, far, git } = await start(t, { message: "{task}" });
  git("tag", "topic");
  git("tag", "main");
  git("tag", "origin/main");
  await publish();
  assert.equal(far("for-each-ref", "--format=%(refname)"), "refs/heads/main\nrefs/heads/topic");
  git("checkout", "-q", "main", "--");
  assert.match(await publish(), /^不能直接提交到 main，/);
});

test("kuai 没说创建了什么：不算成了", async (t) => {
  const { publish } = await start(t, { message: "{task}" });
  assert.equal(await publish(), "已推送 topic，创建合并请求失败：");
});

test("没给提交说明的模板：用任务名称", async (t) => {
  const { publish, far } = await start(t, {});
  await publish();
  assert.equal(far("log", "-1", "--format=%s", "topic"), "更新依赖");
});
