// 任务步骤：把这次运行的改动提交、推送，再经 `kuai forge` 创建合并请求。重来一次也行：提交过的不再提交，已有合并
// 请求的不再创建。
"use strict";

const { fail, output, run, serve, settings } = require("./kuai.js");
const { fill, last, redact, titled } = require("./text.js");

/** 没人在场：要账号、口令、确认主机密钥的马上失败，不弹窗，也不等。 */
const UNATTENDED = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GCM_INTERACTIVE: "never", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force", LC_ALL: "C.UTF-8" };

/** 还没解决的冲突，`git status --porcelain` 开头的两个字。 */
const CONFLICTS = /^(DD|AU|UD|UA|DU|AA|UU) /m;

/** 在 `cwd` 里跑 git 的那几个：`ask` 不管成不成都回，`git` 不成就报错，`show` 另把命令和输出写进这一步的输出。 */
function gitIn({ cwd, key, signal }) {
  const ask = (args, more = {}) => run("git", ["-C", cwd, ...args], { signal, env: UNATTENDED, timeout: 60_000, ...more });
  const broke = (args, done) => fail(redact(last(done.stderr) || last(done.stdout)) || `git ${args[0]}：${done.code}`);
  const git = async (args, more) => {
    const done = await ask(args, more);
    if (done.code !== 0) throw broke(args, done);
    return done.stdout.trim();
  };
  const show = async (args, more) => {
    output(key, redact(`$ git ${args.join(" ")}\n`));
    const done = await ask(args, more);
    output(key, redact(`${done.stdout}${done.stderr}`));
    if (done.code !== 0) throw broke(args, done);
    return done.stdout.trim();
  };
  return { ask, git, show };
}

/** 推送到哪个远程：分支设了的，不然 `origin`，不然唯一的那个。 */
async function remoteOf({ ask, git }, branch) {
  for (const name of [`branch.${branch}.pushRemote`, "remote.pushDefault", `branch.${branch}.remote`]) {
    const set = (await ask(["config", "--get", name])).stdout.trim();
    if (set && set !== ".") return set;
  }
  const all = (await git(["remote"])).split("\n").filter(Boolean);
  if (all.includes("origin")) return "origin";
  if (all.length === 1) return all[0];
  throw all.length === 0 ? fail("仓库没有远程，无法推送", { en: "The repository has no remote to push to" }) : fail("仓库有多个远程，请设置 remote.pushDefault", { en: "The repository has several remotes; set remote.pushDefault" });
}

/** 可能是远程默认分支的，头一个最像：它现在的、本地记着的（改过名的还是旧的），问不到的再加上本地看得到的 `main`、`master`。 */
async function homesOf({ ask }, remote, signal) {
  const near = `refs/remotes/${remote}/`;
  const head = (await ask(["symbolic-ref", "-q", `${near}HEAD`])).stdout.trim();
  const said = await ask(["ls-remote", "--symref", remote, "HEAD"]).catch(() => signal.throwIfAborted());
  const now = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(said?.stdout ?? "")?.[1];
  const homes = [now, head.startsWith(near) && head.slice(near.length)].filter(Boolean);
  for (const name of now ? [] : ["main", "master"]) {
    if ((await ask(["show-ref", "--verify", "--quiet", `${near}${name}`])).code === 0) homes.push(name);
  }
  return homes;
}

/** 有没有这次运行带来的提交：比工作树开出来的那个提交多的，没有工作树的比目标分支多的。 */
async function ahead({ ask }, { base }, remote, target) {
  const from = base ? [`${base}..HEAD`] : target ? [`refs/remotes/${remote}/${target}..HEAD`] : ["HEAD", "--not", `--remotes=${remote}`];
  const { code, stdout } = await ask(["rev-list", "--count", ...from]);
  return code !== 0 || Number(stdout) > 0;
}

/** 经 `kuai` 做一件事：回它写的 JSON 和成没成，没成时报的错。 */
async function kuai(args, { signal, lang, input }) {
  const done = await run(process.env.KUAI_BIN, ["--json", ...args], { signal, input, timeout: 120_000, env: { KUAI_LANG: lang } });
  let answer = null;
  try {
    answer = JSON.parse(done.stdout);
  } catch {}
  return { ok: done.code === 0, answer, said: redact(last(done.stderr).replace(/^kuai: /, "")) };
}

/** 创建合并请求，回 `{message, url}`。平台没指定、只能打开网页的不算失败。 */
async function request({ run: at, values, lang, signal, key }, { branch, remote, target }) {
  const say = (zh, en) => (lang === "en" ? en : zh);
  const where = ["--repo", at.cwd, "--remote", remote];
  const made = await kuai(["forge", "create", ...where, "--source", branch, ...(values.target ? ["--target", target] : []), `--title=${titled(values.title, at.task.name)}`, "--body", "-", ...(values.draft ? ["--draft"] : [])], { signal, lang, input: at.reply });
  const name = made.answer?.place?.request || say("合并请求", "pull request");
  const open = made.answer?.request;
  if (open && made.ok) {
    const { id, url } = open;
    output(key, `${id}  ${url}\n`);
    return { message: say(`已创建${name} ${id}`, `Created ${name} ${id}`), url };
  }
  // 已经有了：上次做到一半，或者 AI 自己创建的
  if (open) return { message: say(`已推送到${name} ${open.id}`, `Pushed to ${name} ${open.id}`), url: open.url };
  const why = made.answer?.trouble?.why;
  if (["nowhere", "unset", "plain"].includes(why)) {
    output(key, `${made.said}\n`);
    return { message: say(`已推送 ${branch}，未创建合并请求：${made.said}`, `Pushed ${branch}, no pull request created: ${made.said}`) };
  }
  throw fail(`已推送 ${branch}，创建合并请求失败：${made.said}`, { en: `Pushed ${branch}, but creating the pull request failed: ${made.said}` });
}

serve({
  async "step.run"({ key, values, run: at, by }, { signal }) {
    const lang = by.lang;
    const all = gitIn({ cwd: at.cwd, key, signal });
    const { ask, git, show } = all;
    if ((await ask(["rev-parse", "--is-inside-work-tree"])).stdout.trim() !== "true") {
      throw fail(`不是 git 仓库：${at.cwd}`, { en: `Not a git repository: ${at.cwd}` });
    }
    // 不用 `--short`：有同名标签的会写成 `heads/<名字>`
    const branch = /^refs\/heads\/(.+)$/.exec((await ask(["symbolic-ref", "-q", "HEAD"])).stdout.trim())?.[1];
    if (!branch) throw fail("当前未检出分支，无法推送", { en: "No branch is checked out, nothing to push" });
    const remote = await remoteOf(all, branch);
    const homes = await homesOf(all, remote, signal);
    const target = values.target || homes[0] || "";
    // 不在新建的工作树里，说不准现在是不是就在主分支上：不替用户提交、推送
    if (!target && !at.base) {
      // 可以写成带账号密码的网址
      const name = redact(remote);
      throw fail(`无法确定 ${name} 的默认分支，请填写「目标分支」`, { en: `Cannot tell the default branch of ${name}; fill in "Target branch"` });
    }
    // 直接推到主分支上就没有合并请求了，也不该替用户这么做
    if ([target, ...homes].includes(branch)) {
      throw fail(`不能直接提交到 ${branch}，请在「运行前」添加「新建工作树」`, { en: `Cannot commit directly to ${branch}; add "New worktree" to the steps before the run` });
    }

    // 子模块里没提交的不是这个仓库的改动；用户设了不列新文件的也要列
    const changed = await git(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"]);
    if (CONFLICTS.test(changed)) throw fail("有未解决的冲突，未提交", { en: "Unresolved conflicts, nothing committed" });
    if (changed) {
      await show(["add", "--all"]);
      const message = fill(settings.message ?? "", { task: at.task.name, reply: at.reply });
      await show(["commit", "--file", "-"], { input: message, timeout: 300_000 });
    } else if (!(await ahead(all, at, remote, target))) {
      return { skip: true, message: lang === "en" ? "No changes" : "没有改动" };
    }
    await show(["push", "--set-upstream", remote, `HEAD:refs/heads/${branch}`], { timeout: 300_000 });
    return { ...(await request({ run: at, values, lang, signal, key }, { branch, remote, target })), clean: true };
  },
});
