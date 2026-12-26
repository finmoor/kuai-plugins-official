// Antigravity CLI 把会话存在哪。
//
// 配置目录是 `~/.gemini`（参数 `--gemini_dir` 另指），下面的 `antigravity-cli/` 里：
//
// - `brain/<会话号>/.system_generated/logs/transcript_full.jsonl`：记录，旁边的 `transcript.jsonl` 是截短的。
//   子代理也各有一个会话号。
// - `conversation_summaries.db`：列表，标题、工作目录都在里面。读它要 Node.js 22.5 起自带的 `node:sqlite`。
// - `history.jsonl`：每说一句记一行，带着工作目录和会话号。没有 `node:sqlite` 时照它认目录。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const { peek } = require("./jsonl.js");
const { first } = require("./records.js");

const HISTORY = 16 * 1024 * 1024;

let sqlite;
try {
  sqlite = require("node:sqlite");
} catch {
  // 旧的 Node.js 没有
}

/** 参数表里 `names` 后面的那个值（`--flag 值`、`--flag=值`）；没有是空的。 */
function flag(argv, ...names) {
  for (let index = 0; index < argv.length; index++) {
    if (names.includes(argv[index]) && index + 1 < argv.length) return argv[index + 1];
    const at = argv[index].indexOf("=");
    if (at > 0 && names.includes(argv[index].slice(0, at))) return argv[index].slice(at + 1);
  }
  return "";
}

/** 参数里另指了配置目录的照它，没有是 `~/.gemini`。 */
function configDir(argv = []) {
  return path.resolve(flag(argv, "--gemini_dir", "-gemini_dir") || path.join(os.homedir(), ".gemini"));
}

const dataDir = (config) => path.join(config, "antigravity-cli");

/** 会话号要拼进路径和命令行，别的样子的不要。 */
const proper = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);

/** 一个会话的记录文件；还没有的是空的。 */
function transcript(config, id) {
  return logged(path.join(dataDir(config), "brain"), id);
}

/** 同 [transcript]，`brain` 是放着各个会话的那个目录。 */
function logged(brain, id) {
  if (!proper(id)) return "";
  const dir = path.join(brain, id, ".system_generated", "logs");
  return ["transcript_full.jsonl", "transcript.jsonl"].map((name) => path.join(dir, name)).find((file) => fs.existsSync(file)) ?? "";
}

/** 存着的全部会话：`{id, file, updated, size, config}`，子代理的也在里面。 */
function everything(config) {
  let ids;
  try {
    ids = fs.readdirSync(path.join(dataDir(config), "brain"));
  } catch {
    // 没用过
    return [];
  }
  return ids.flatMap((id) => {
    const file = transcript(config, id);
    if (!file) return [];
    try {
      const { mtimeMs, size } = fs.statSync(file);
      return [{ id, file, updated: Math.round(mtimeMs), size, config }];
    } catch {
      return [];
    }
  });
}

/** 列表里的行 `{conversation_id, title, workspace_uris, non_top_level}`；读不了是 null。`id` 空着是全部。 */
function summaries(config, id = "") {
  if (!sqlite) return null;
  let db;
  try {
    db = new sqlite.DatabaseSync(path.join(dataDir(config), "conversation_summaries.db"), { readOnly: true });
    const ask = "select conversation_id, title, workspace_uris, non_top_level from conversation_summaries";
    return id ? db.prepare(`${ask} where conversation_id = ?`).all(id) : db.prepare(ask).all();
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** 记录里写的位置：`file:///home/me/a.png`，或者本来就是路径。 */
const local = (uri) => (uri.startsWith("file:") ? fileURLToPath(uri) : path.normalize(uri));

/** `["file:///home/me/app"]` → 第一个目录。 */
function workspace(uris) {
  try {
    return local(JSON.parse(uris)[0]);
  } catch {
    return "";
  }
}

/** 各个会话的标题、在哪个目录、是不是子代理的：会话号 → `{title, cwd, child}`。 */
function details(config) {
  const found = new Map();
  for (const { conversationId, workspace: cwd } of peek(path.join(dataDir(config), "history.jsonl"), HISTORY, { end: true })) {
    if (conversationId && typeof cwd === "string") found.set(conversationId, { title: "", cwd, child: false });
  }
  for (const row of summaries(config) ?? []) {
    const cwd = workspace(row.workspace_uris) || found.get(row.conversation_id)?.cwd || "";
    found.set(row.conversation_id, { title: row.title ?? "", cwd, child: Boolean(row.non_top_level) });
  }
  return found;
}

/** 程序给一个会话起的标题；还没起、读不了是空的。 */
const named = (config, id) => summaries(config, id)?.[0]?.title ?? "";

/** 列表里写什么：程序起的标题，没有的用头一句话。子代理的、没说过话的是空的。 */
function title(one, detail) {
  if (detail?.child) return "";
  const said = first(one.file);
  return said === null ? "" : detail?.title || said;
}

function samePath(a, b) {
  const clean = (text) => path.resolve(text).replace(/[/\\]+$/, "");
  return process.platform === "win32" ? clean(a).toLowerCase() === clean(b).toLowerCase() : clean(a) === clean(b);
}

/** 几套配置里只看一遍的那几套：照真实的路径认。 */
function distinct(configs) {
  const seen = new Set();
  return configs.filter((config) => {
    let real = config;
    try {
      real = fs.realpathSync.native(config);
    } catch {
      // 没用过的
    }
    return !seen.has(real) && seen.add(real);
  });
}

module.exports = { configDir, dataDir, details, distinct, everything, flag, local, logged, named, proper, samePath, title, transcript };
