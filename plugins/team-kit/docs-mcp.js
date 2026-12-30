// 团队文档的 MCP 服务：标准输入输出上一行一个 JSON。只读环境变量 TEAM_DOCS 指的那个目录。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const KINDS = new Set([".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc"]);
const MOST_FILES = 5000;
const MOST_BYTES = 1 << 20;

const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TOOLS = [
  {
    name: "search_docs",
    description: "Search the team's docs. Returns the matching files with line numbers and the matching lines; read them with read_doc.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for. Files that contain more of them come first." },
        limit: { type: "integer", description: "How many files to return, 10 by default", minimum: 1, maximum: 50 },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "read_doc",
    description: "Read one of the team's docs.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path as returned by search_docs" },
        from: { type: "integer", description: "First line, 1 by default", minimum: 1 },
        lines: { type: "integer", description: "How many lines, 400 by default", minimum: 1, maximum: 2000 },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function root() {
  const set = (process.env.TEAM_DOCS ?? "").trim();
  if (!set) throw new Error("The docs folder is not set. Set it in the settings of the team-kit plugin.");
  const dir = path.resolve(set.replace(/^~(?=$|[\\/])/, os.homedir()));
  try {
    return fs.realpathSync(dir);
  } catch {
    throw new Error(`The docs folder does not exist: ${set}`);
  }
}

/** 目录里的文档，相对路径，一律用 /。隐藏的、node_modules 不看，链接不跟。 */
function docs(dir) {
  const found = [];
  const queue = [""];
  while (queue.length && found.length < MOST_FILES) {
    const at = queue.shift();
    let inside = [];
    try {
      inside = fs.readdirSync(path.join(dir, at), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const one of inside.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (one.name.startsWith(".") || one.name === "node_modules") continue;
      const name = at ? `${at}/${one.name}` : one.name;
      if (one.isDirectory()) queue.push(name);
      else if (one.isFile() && KINDS.has(path.extname(one.name).toLowerCase())) found.push(name);
    }
  }
  return found.slice(0, MOST_FILES);
}

function text(file) {
  const { size } = fs.statSync(file);
  if (size > MOST_BYTES) throw new Error("The file is larger than 1 MB");
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
}

function search({ query, limit = 10 }) {
  const words = [...new Set(String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean))];
  if (!words.length) throw new Error("query is empty");
  const dir = root();
  const hits = [];
  for (const name of docs(dir)) {
    let lines;
    try {
      lines = text(path.join(dir, name));
    } catch {
      continue;
    }
    const seen = new Set(words.filter((word) => name.toLowerCase().includes(word)));
    const matched = [];
    lines.forEach((line, at) => {
      const low = line.toLowerCase();
      const has = words.filter((word) => low.includes(word));
      has.forEach((word) => seen.add(word));
      if (has.length) matched.push({ at: at + 1, line: line.trim().slice(0, 200), n: has.length + (/^#/.test(line) ? 1 : 0) });
    });
    if (!seen.size) continue;
    const best = matched.sort((a, b) => b.n - a.n || a.at - b.at).slice(0, 3).sort((a, b) => a.at - b.at);
    hits.push({ name, seen: seen.size, n: matched.length, best });
  }
  hits.sort((a, b) => b.seen - a.seen || b.n - a.n || (a.name < b.name ? -1 : 1));
  if (!hits.length) return "No matches";
  const most = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 50);
  const shown = hits.slice(0, most).map((hit) => [hit.name, ...hit.best.map((one) => `  ${one.at}: ${one.line}`)].join("\n"));
  if (hits.length > most) shown.push(`${hits.length - most} more files match`);
  return shown.join("\n");
}

function read({ path: name, from = 1, lines = 400 }) {
  const dir = root();
  let file;
  try {
    file = fs.realpathSync(path.resolve(dir, String(name ?? "")));
  } catch {
    throw new Error(`No such doc: ${name}`);
  }
  // 出了目录的、不是文档的都不给
  const inside = path.relative(dir, file);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside) || !KINDS.has(path.extname(file).toLowerCase())) {
    throw new Error(`No such doc: ${name}`);
  }
  const all = text(file);
  const start = Math.max(Math.trunc(Number(from)) || 1, 1);
  const count = Math.min(Math.max(Math.trunc(Number(lines)) || 400, 1), 2000);
  const part = all.slice(start - 1, start - 1 + count);
  const end = start - 1 + part.length;
  return part.join("\n") + (end < all.length ? `\n\n[lines ${start}-${end} of ${all.length}]` : "");
}

function answer({ method, params = {} }) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "team-docs", version: "1.0.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const run = { search_docs: search, read_doc: read }[params.name];
      if (!run) throw Object.assign(new Error(`Unknown tool: ${params.name}`), { code: -32602 });
      try {
        return { content: [{ type: "text", text: run(params.arguments ?? {}) }] };
      } catch (error) {
        return { content: [{ type: "text", text: error.message }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error("Method not found"), { code: -32601 });
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let ask;
  try {
    ask = JSON.parse(line);
  } catch {
    return;
  }
  if (ask.id === undefined || !ask.method) return;
  let reply;
  try {
    reply = { result: answer(ask) };
  } catch (error) {
    reply = { error: { code: error.code ?? -32603, message: error.message } };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: ask.id, ...reply })}\n`);
});
