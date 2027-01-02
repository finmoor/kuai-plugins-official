// 带上 Kuai 的 MCP 服务：写一个扩展，用 `-e` 带上，里面逐个 `registerMcpServer`。用户 mcp.json 里同名的优先。
// pi 不认 SSE。
"use strict";
const path = require("node:path");

function carry({ dir, mcp }) {
  if (mcp.length === 0) return {};
  const servers = Object.fromEntries(
    mcp.map((one) => [
      one.name,
      one.type === "stdio" ? { command: one.command, args: one.args ?? [], env: one.env ?? {} } : { url: one.url, headers: one.headers ?? {} },
    ]),
  );
  // 一个配错了不连累别的
  const text = `// Written by Kuai for this session. Do not edit.
const servers: Record<string, any> = ${JSON.stringify(servers, null, 2)};
export default function (pi: any) {
  for (const [name, config] of Object.entries(servers)) {
    try {
      pi.registerMcpServer(name, config);
    } catch (err) {
      console.error(\`Kuai: \${name}: \${err}\`);
    }
  }
}
`;
  const file = path.join(dir, "kuai.ts");
  return { insert: ["-e", file], files: [{ path: file, text }] };
}

module.exports = { carry };
