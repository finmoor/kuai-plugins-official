// Antigravity CLI（https://antigravity.google）的 agent 实现：Node.js 写的插件，不依赖别的包。
//
// 收发在 kuai.js 里；各条消息带什么见 plugins/docs/session.md、screen.md。
"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Books, entries, search, unwatch } = require("./jsonl.js");
const { codes, dirty, fail, run, serve } = require("./kuai.js");
const models = require("./models.js");
const { oneshot } = require("./oneshot.js");
const { blame, reader } = require("./records.js");
const sessions = require("./sessions.js");
const { stopped, view } = require("./view.js");

/** 统一的权限模式 → 启动参数。「每次询问」没有参数，另写一份只管这一次的设置（[`supervised`]）。 */
const MODES = { edits: ["--mode", "accept-edits"], auto: ["--mode", "auto"], plan: ["--mode", "plan"], full: ["--dangerously-skip-permissions"] };
/** 设置里的 `agentMode` → 统一的权限模式；没写的是自动 */
const SAVED = { "": "supervised", "accept-edits": "edits", plan: "plan" };
const SKIP = "--dangerously-skip-permissions";
/** 问到的版本用这么久（毫秒）：几个终端一起恢复时只问一次，程序更新了也看得到 */
const FRESH = 60_000;
/** 标题隔这么久看一次（毫秒） */
const TITLED = 3_000;
const IMAGE_MAX = 32 * 1024 * 1024;

/** 各个终端里的这一次运行：`at.session` → {run, cwd, argv, config, conversation, file, turn, …} */
const runs = new Map();
/** 读过的记录 */
const books = new Books(reader);

/** `at` 说的那次运行。没收到过它的 `session.open`（这个进程重起过）、已经换成下一次的：回「过期」，kuaid 会重新打开。 */
function running(at) {
  const found = runs.get(at.session);
  if (found?.run !== at.run) throw fail("没有这个会话", { code: codes.STALE, en: "No such session" });
  return found;
}

/** `renew`：新开了会话，程序可能更新过 */
const asked = { at: 0, version: null, renew: true };

/** 装着的是哪一版。先回手上的，不等：问到了下一次 `locate` 带上。问到了的一直用，新开了会话再问。 */
function programVersion() {
  if ((asked.renew || !asked.version) && Date.now() - asked.at >= FRESH) {
    Object.assign(asked, { at: Date.now(), renew: false });
    // 有的版本每运行一次留一个日志，从不清理
    run("agy", ["--log-file", os.devNull === "/dev/null" ? "/dev/null" : "NUL", "--version"]).then(
      ({ stdout }) => {
        asked.version = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? asked.version;
      },
      () => {},
    );
  }
  return asked.version ? { version: asked.version } : {};
}

/** 一个对话引用指的那份记录：`{config, file}`。 */
function referred(ref) {
  const config = ref?.origin?.config_dir || sessions.configDir();
  return { config, file: sessions.transcript(config, ref?.conversation) };
}

/** 命令里自己写的 `--settings`：直接写着的 JSON，或者一个文件。没写是空的，读不出来是 null。 */
function ownSettings({ argv = [], cwd = "", home = "" } = {}) {
  // 写了几份的，程序只认最后一份
  const own = argv.flatMap((arg, at) => (arg === "--settings" ? [argv[at + 1]] : arg.startsWith("--settings=") ? [arg.slice(11)] : [])).at(-1);
  if (!own) return {};
  try {
    const settings = JSON.parse(own.trimStart().startsWith("{") ? own : fs.readFileSync(path.resolve(cwd || ".", own.replace(/^~(?=[\\/])/, home || "~")), "utf8"));
    return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : null;
  } catch {
    return null;
  }
}

/**
 * 「每次询问」：程序没有这样的参数，用 `--settings` 只给这一次的设置。写成文件，免得引号过不了命令行。命令里自己写的那份
 * （`own`）并进来：程序只认最后一份。
 */
function supervised(own) {
  // 平时设成命令不用问的（`always-proceed`），这一次也要问
  const asks = ["request-review", "strict"].includes(own.toolPermission) ? own.toolPermission : "request-review";
  const text = JSON.stringify({ ...own, agentMode: "", toolPermission: asks });
  const name = createHash("sha256").update(text).digest("hex").slice(0, 8);
  const file = path.join(process.env.KUAI_PLUGIN_DATA || os.tmpdir(), `supervised-${name}.json`);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) fs.writeFileSync(file, text);
  return ["--settings", file];
}

/** 启动、恢复的参数表。出的是参数表，不是一行命令：怎么加引号是 kuaid 的事。 */
function plan(ask, resume) {
  const argv = ask.ctx?.argv?.length ? [...ask.ctx.argv] : ["agy"];
  const refused = [];
  const refuse = (option, why, why_en) => refused.push({ option, why, why_en });
  // 启动时指定不了会话号，里面的进程从外面又看不见：认不出是哪个对话
  if (ask.runner) refuse("chat", "Antigravity CLI 在运行环境中只能以终端方式使用", "In a runner, Antigravity CLI can only be used as a terminal");
  let conversation;
  if (resume) {
    conversation = ask.ref?.conversation;
    if (!sessions.proper(conversation)) throw fail("会话号不正确", { code: codes.BAD_PARAMS, en: "Invalid conversation ID" });
    argv.push("--conversation", conversation);
  }
  const { model, effort, mode, ...others } = Object.fromEntries(Object.entries(ask.options ?? {}).filter(([, value]) => value !== null && value !== ""));
  if (model) argv.push("--model", String(model));
  if (effort) {
    if (models.EFFORTS.includes(effort)) argv.push("--effort", effort);
    else refuse("effort", "没有这一档思考深度", "Unknown effort level");
  }
  const own = mode === "supervised" ? ownSettings(ask.ctx) : null;
  if (own) argv.push(...supervised(own));
  else if (mode === "supervised") refuse("mode", "无法读取命令中的 --settings，未能使用「每次询问」", "Could not read --settings in the command, so the permission mode was not changed");
  else if (Object.hasOwn(MODES, mode)) argv.push(...MODES[mode]);
  else if (mode) refuse("mode", "没有这种权限模式", "Unknown permission mode");
  for (const option of Object.keys(others)) refuse(option, "不支持这个选项", "Unsupported option");
  return {
    argv,
    with_prompt: { argv: [...argv, "-i", "{prompt}"] },
    env: {},
    ...(conversation ? { conversation } : {}),
    ready_ms: 60_000,
    refused,
  };
}

/** 能选的模型、思考深度、权限模式。模型请 kuaid 去问：它用一套空的配置跑，不会带起用户配的 MCP 服务。 */
async function caps({ ctx }, { signal }) {
  const { code, stdout, stderr } = await run(process.env.KUAI_BIN || "kuai", ["api", "models.list", JSON.stringify({ command: ctx.command || "agy" })], { signal, timeout: 90_000 });
  let listed = [];
  if (code === 0) {
    const answer = JSON.parse(stdout);
    listed = models.group(answer.models ?? answer);
    models.learn(listed);
  } else if (/sign in|未登录|not (logged|signed) in/i.test(stderr)) {
    throw fail("请先登录 Antigravity CLI", { code: codes.LOGIN, en: "Sign in to Antigravity CLI first" });
  } else {
    // 一时问不到：照上次问到的、内置的
    console.error(`无法获取模型列表：${stderr.trim()}`);
    listed = models.known();
  }
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(path.join(sessions.dataDir(sessions.configDir(ctx.argv)), "settings.json"), "utf8"));
  } catch {
    // 没有设置文件
  }
  // 命令里写了的照命令，没写的照设置
  const chosen = models.split(sessions.flag(ctx.argv, "--model"));
  const { name, effort } = models.splitName(String(settings.model ?? ""));
  const preset = chosen.model ? (one) => one.id === chosen.model : (one) => one.name === name;
  const deep = sessions.flag(ctx.argv, "--effort") || (chosen.model ? chosen.effort : effort);
  const flag = sessions.flag(ctx.argv, "--mode") || "-";
  const written = Object.keys(MODES).find((id) => MODES[id][1] === flag);
  const mode = ctx.argv.includes(SKIP) ? "full" : (written ?? SAVED[settings.agentMode] ?? "auto");
  return {
    models: listed.map(({ id, name: label, efforts }) => ({
      id,
      name: label,
      efforts,
      ...(preset({ id, name: label }) ? { default: true, ...(deep ? { effort: deep } : {}) } : {}),
    })),
    modes: ["supervised", "edits", "auto", "plan", "full"].map((id) => ({ id, ...(id === mode ? { default: true } : {}) })),
    commands: COMMANDS.map(([name, detail]) => ({ name, detail })),
    // 干活时说的话默认排到这一轮完了，设置里能改成马上插进去
    steer: settings.queuedMessages === "send-immediately",
  };
}

/** 「/」菜单里列的：在对话里用得上的几个，说明是程序自己写的。 */
const COMMANDS = [
  ["artifact", "View and review artifacts"],
  ["compact", "Compact the conversation now (summarize history to free up the context window)"],
  ["goal", "Run until the specified goal is completely finished"],
  ["btw", "Ask a side question without interrupting the current task"],
  ["boost", "Invoke the Boost multi-agent orchestrator for complex tasks"],
  ["teamwork", "Invoke a team of agents to autonomously tackle large projects"],
  ["schedule", "Run an instruction on a recurring schedule or as a one-time timer"],
  ["learn", "Reflect on recent successes or corrections to capture reusable skills or rules"],
  ["context", "Visualize current context usage"],
];

/**
 * 模型正说着时被打断、出了错，记录里都不写，画面上才看得到（`view` 记下的 `now.end`）：替它写上这一轮怎么停的。
 * 说了下一句以后记录里自己补上，编号一样；出错的原话只有画面上有，留着。`end` 是读之前看到的。
 */
function halted(now, answer, end) {
  now.turn = answer.info?.turn ?? answer.items.reduce((most, item) => Math.max(most, item.turn), now.turn ?? 0);
  // 看到以后读的这一次里最后一轮就是它
  if (end) end.turn ??= now.turn;
  if (end?.turn && end.text) now.errors = { ...now.errors, [`e${end.turn}`]: { text: end.text, fail: blame(end.text).fail } };
  // 记录里的第几次改乘二，中间空出来的给这里写的：记录里再改时还是比它新
  const items = answer.items.map((item) => ({ ...item, rev: item.rev * 2, ...now.errors?.[item.id] }));
  now.live ??= new Map();
  for (const item of items) item.status === "running" ? now.live.set(item.id, item) : now.live.delete(item.id);
  if (!answer.open_turn || end?.turn !== now.turn) return { ...answer, items };
  const put = (id, more) => items.push({ id: `${id}${now.turn}`, rev: 1, turn: now.turn, at: end.at, end: end.at, status: "done", ...more });
  for (const item of now.live.values()) items.push({ ...item, rev: item.rev + 1, end: end.at, status: "stopped" });
  if (end.text) put("e", { kind: "error", ...now.errors[`e${now.turn}`] });
  put("t", { kind: "turn", ms: 0, stop: end.text ? blame(end.text).stop : "interrupted" });
  return { ...answer, open_turn: false, items };
}

/** 程序给对话起的标题在它的列表里，隔一会儿看一次；变了的写进 `info`。 */
function entitle(now, answer) {
  if (answer.state !== "ok") return answer;
  if (answer.info) now.info = answer.info;
  if (Date.now() - (now.looked ?? 0) >= TITLED) {
    now.looked = Date.now();
    now.title = sessions.named(now.config, now.conversation) || now.title || "";
  }
  if (!answer.info && now.title === now.told) return answer;
  now.told = now.title;
  return { ...answer, info: { ...now.info, ...(now.title ? { title: now.title } : {}) } };
}

/** 对话里的一张图：编号是第几步的第几张，子代理生成的前面写着是哪个子代理；图在哪写在记录里。 */
async function image(main, id) {
  const [, agent, step, index] = /^(?:([\w-]+)\/)?(\d+)#(\d+)$/.exec(id) ?? [];
  // `brain/<会话号>/.system_generated/logs/<记录>`
  const file = agent && main ? sessions.logged(path.resolve(main, "../../../.."), agent) : main;
  let found;
  // 回退过的对话里一步可能有几份，后写的算数
  if (file && step) for await (const entry of entries(file, (line) => line.includes('"media"'))) if (entry.step_index === Number(step)) found = entry.media?.[Number(index)];
  const missing = () => fail("未找到图片", { code: codes.MISSING, en: "Image not found" });
  if (!/^image\//.test(found?.mime_type) || typeof found.uri !== "string") throw missing();
  let from;
  let size;
  try {
    from = sessions.local(found.uri);
    ({ size } = await fs.promises.stat(from));
  } catch {
    throw missing();
  }
  if (size > IMAGE_MAX) throw fail("图片过大", { code: codes.TOO_BIG, en: "The image is too large" });
  return { mime: found.mime_type, data: (await fs.promises.readFile(from)).toString("base64") };
}

const requests = {
  // 一个终端里起了 agy：记下这次运行（会话组、画面组各来一次）
  "session.open"(params) {
    const { session, run: number } = params.at;
    const known = runs.get(session);
    if (known?.run > number) return {};
    // 上一次运行留下的不要
    const old = known?.run === number ? known : {};
    const argv = params.argv?.length ? params.argv : (old.argv ?? []);
    runs.set(session, { ...old, run: number, argv, config: sessions.configDir(argv), conversation: old.conversation ?? "", file: old.file ?? "" });
    asked.renew = true;
    return {};
  },

  // 预设用的是哪一套配置：休眠、归档以后照它找记录
  "config.resolve": ({ ctx }) => ({ origin: { config_dir: sessions.configDir(ctx.argv), cwd: ctx.cwd } }),

  launch: (ask) => plan(ask, false),
  resume: (ask) => plan(ask, true),

  // 这次运行连着哪个对话：kuaid 照进程认出来的。还没认出来、命令里写着接哪个的先照命令
  locate({ at, conversation }) {
    const now = running(at);
    const id = conversation || now.conversation || sessions.flag(now.argv, "--conversation", "--resume", "-r");
    // 启动时给了完全访问的，在哪种模式下都不问
    const loose = now.argv.includes(SKIP) ? { loose: true } : {};
    if (!sessions.proper(id)) return { state: "pending", ...loose, ...programVersion() };
    // 头一次认出来的：画面可能先看过了，看到的停下是它的
    if (id !== now.conversation) Object.assign(now, { conversation: id, file: "", turn: 0, end: now.conversation ? undefined : now.end, errors: undefined, live: undefined, title: "", told: undefined, looked: 0 });
    now.file ||= sessions.transcript(now.config, id);
    return {
      state: "bound",
      conversation: id,
      records: now.file ? { file: now.file } : {},
      sure: Boolean(conversation),
      ...loose,
      ...programVersion(),
    };
  },

  async "records.read"(ask) {
    if (!ask.at) return books.read(referred(ask.ref).file, ask);
    const now = running(ask.at);
    // 还没说第一句话的没有文件
    now.file ||= sessions.transcript(now.config, now.conversation);
    const { end, resting } = now;
    const answer = await books.read(now.file, ask, resting);
    // 往前翻的：最后一轮怎么停的、标题都和它没关系
    if (ask.mode === "before") return { ...answer, items: answer.items.map((item) => ({ ...item, ...now.errors?.[item.id] })) };
    now.open = answer.open_turn;
    return entitle(now, halted(now, answer, end));
  },

  "records.image": ({ at, ref, id }) => image(at ? running(at).file : referred(ref).file, id),

  // 一个目录下的对话，最近的在前。子代理的、没说过话的不列
  "sessions.list"({ ctx, after, limit }) {
    const config = sessions.configDir(ctx.argv);
    const about = sessions.details(config);
    const all = sessions
      .everything(config)
      .filter(({ id }) => about.get(id)?.cwd && sessions.samePath(about.get(id).cwd, ctx.cwd))
      .sort((a, b) => b.updated - a.updated);
    const page = [];
    let from = Number(after ?? 0) || 0;
    // 说没说过话要读文件才知道：凑够一页就停，下一页从这里接着
    for (; from < all.length && page.length < (limit > 0 ? limit : 50); from++) {
      const one = all[from];
      const title = sessions.title(one, about.get(one.id));
      if (title === "") continue;
      page.push({ ref: { program: ctx.program, conversation: one.id, origin: { config_dir: config, cwd: about.get(one.id).cwd }, records: { file: one.file } }, title, updated: one.updated });
    }
    return { sessions: page, ...(from < all.length ? { next: String(from) } : {}) };
  },

  // 在存着的全部对话里找字
  "sessions.search"(ask) {
    const configs = sessions.distinct(ask.ctxs.map((ctx) => sessions.configDir(ctx.argv)));
    const about = new Map();
    return search(ask, configs.flatMap(sessions.everything), reader, (one) => {
      if (!about.has(one.config)) about.set(one.config, sessions.details(one.config));
      const detail = about.get(one.config).get(one.id);
      const title = sessions.title(one, detail);
      if (title === "") return null;
      return { ref: { program: ask.ctxs[0].program, conversation: one.id, origin: { config_dir: one.config, cwd: detail?.cwd ?? "" }, records: { file: one.file } }, title };
    });
  },

  // 转交给别家时：记录在哪个文件
  "handoff.path"(ask) {
    const { file } = referred(ask.ref);
    if (!file) throw fail("未找到该对话的记录", { code: codes.MISSING, en: "The record of this conversation was not found" });
    return { path: file };
  },

  caps,
  oneshot,

  // 一屏字 → 现在是哪种界面
  view(ask) {
    const now = runs.get(ask.at.session);
    if (now?.run !== ask.at.run) return view(ask.screen);
    // 等人过目的计划在对话的目录里
    const seen = view(ask.screen, (name) => {
      const file = path.join(sessions.dataDir(now.config), "brain", now.conversation || "-", path.basename(name));
      try {
        return { file, body: fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/) };
      } catch {
        return null;
      }
    });
    // 启动时给了完全访问的，状态行上照样写着「自动」这些，做什么都不问；「规划」是另一回事
    if (now.argv.includes(SKIP) && seen.status?.mode && seen.status.mode !== "plan") seen.status = { ...seen.status, mode: "full" };
    // 记录最后写着出错：在重试的画面上还转着，停在输入框上的就是不再重试了
    const resting = seen.screen === "input" && seen.busy === "no";
    if (resting && !now.resting && now.open) dirty(ask.at);
    now.resting = resting;
    const end = seen.busy === "no" ? stopped(ask.screen) : null;
    const key = end && `${end.id ?? ""}:${end.text}`;
    if (end && now.end?.key !== key) {
      now.end = { ...end, key, at: Date.now() };
      dirty(ask.at);
    } else if (!end && now.end) {
      // 画面上换掉了：没对上哪一轮的不要，下一次打断是新的一次
      now.end = now.end.turn ? { ...now.end, key: "" } : undefined;
    }
    return seen;
  },
};

// kuaid 发的通知
const notifications = {
  // 在同一个终端里退出再启动：上一次的这一条会在下一次的 `session.open` 之后才到
  "session.close"({ at }) {
    if (runs.get(at.session)?.run !== at.run) return;
    runs.delete(at.session);
    unwatch(at.session);
  },
};

if (require.main === module) serve(requests, { on: notifications });

module.exports = { notifications, plan, requests };
