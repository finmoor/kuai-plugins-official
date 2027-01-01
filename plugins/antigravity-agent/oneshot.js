// 问一句、答一句（`oneshot`）：`agy -p`，提示词走标准输入。在 1.6.7 上核对过。
//
// 它没有不留会话、不加载 MCP 的开关：另给一个配置目录（插件自己的），里面没有用户的 MCP、插件、规则；问完把这次的会话从
// 里面删掉。登录照平时的那份，工具用规则全拦下。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { codes, fail, run } = require("./kuai.js");
const models = require("./models.js");
const { blame } = require("./records.js");
const sessions = require("./sessions.js");

/** 换不掉它的系统提示词，写在问题前面 */
const LEAD = "Reply with the answer only. Do not use any tools.\n\n";
/** 只管这一次的设置：什么都不让它动 */
const SETTINGS = {
  toolPermission: "strict",
  permissions: { deny: ["command(*)", "read_file(*)", "read_file(/)", "write_file(*)", "read_url(*)", "mcp(*)"] },
};
/** 配置目录里这几样不是会话的，留着下次用 */
const KEPT = ["bin", "builtin", "cache", "updater", "installation_id", "last_check.timestamp", "ask.json"];
/** 存登录的文件：系统没有凭据库时才有 */
const LOGINS = ["antigravity-oauth-token", "antigravity-oauth-token-unified"];

/** 正在问的有几个：都问完了才清 */
let asking = 0;

/** 只留 [KEPT] 和登录；删干净了没有。 */
function wipe(own) {
  const data = sessions.dataDir(own);
  let clean = true;
  for (const name of fs.existsSync(data) ? fs.readdirSync(data) : []) {
    if (KEPT.includes(name) || name.includes("oauth")) continue;
    try {
      fs.rmSync(path.join(data, name), { recursive: true, force: true, maxRetries: 3 });
    } catch {
      clean = false;
    }
  }
  return clean;
}

/** 登录存成文件的链过来。Windows 上建符号链接要管理员或开发者模式，不链（登录一般在凭据管理器里）。 */
function linkLogin(config, own) {
  for (const name of LOGINS) {
    const link = path.join(sessions.dataDir(own), name);
    const real = path.join(sessions.dataDir(config), name);
    fs.rmSync(link, { force: true });
    if (process.platform !== "win32" && fs.existsSync(real)) fs.symlinkSync(real, link);
  }
}

/** 没选模型的照用户的设置；思考深度没选的用低的，不分深度的模型不给。 */
function chosen(config, { model, effort }) {
  const known = models.known();
  let id = model;
  if (!id) {
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(sessions.dataDir(config), "settings.json"), "utf8"));
      const { name } = models.splitName(String(settings.model ?? ""));
      id = known.find((one) => one.name === name)?.id;
    } catch {
      // 没有设置文件
    }
  }
  const plain = known.some((one) => one.id === id && one.efforts.length === 0);
  return [...(id ? ["--model", id] : []), ...(plain ? [] : ["--effort", effort || "low"])];
}

/** 没答成的：照它的原话归类。 */
function blamed(said) {
  const { stop } = blame(said);
  return fail(said, { code: stop === "auth" ? codes.LOGIN : stop === "limit" ? codes.LIMIT : codes.OTHER });
}

async function oneshot({ ctx, prompt, model, effort }, { signal }) {
  const own = path.join(process.env.KUAI_PLUGIN_DATA || os.tmpdir(), "ask");
  const config = sessions.configDir(ctx.argv);
  // 上次没来得及清的
  if (asking === 0) wipe(own);
  asking += 1;
  try {
    const settings = path.join(sessions.dataDir(own), "ask.json");
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify(SETTINGS));
    linkLogin(config, own);
    const args = [
      ...["--gemini_dir", own, "--settings", settings, ...chosen(config, { model, effort })],
      ...["--log-file", process.platform === "win32" ? "NUL" : "/dev/null", "--no-server", "--disable-slash-commands"],
      ...["--input-format", "stream-json", "--output-format", "stream-json", "-p", ""],
    ];
    const input = `${JSON.stringify({ event: "user", message: { role: "user", content: LEAD + prompt } })}\n`;
    // 比 kuaid 的时限（5 分钟）早一点
    const { code, stdout, stderr } = await run("agy", args, { signal, timeout: 290_000, cwd: ctx.cwd, env: ctx.env, input });
    const last = stdout.split("\n").findLast((line) => line.includes('"event":"result"'));
    const result = last ? JSON.parse(last).result : {};
    const text = (result.response ?? "").trim();
    if (result.status === "SUCCESS" && text) return { text };
    throw blamed(result.error || stderr.trim() || `agy exited with code ${code}`);
  } finally {
    asking -= 1;
    if (asking === 0) wipe(own);
  }
}

module.exports = { chosen, oneshot, wipe };
