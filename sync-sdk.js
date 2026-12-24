// 开发包换成 Kuai 仓库里现在的那份：sdk/ 和各个插件里的拷贝。
//   node sync-sdk.js <Kuai 仓库的 plugins/sdk>
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const from = process.argv[2];
if (!from) {
  console.error("用法：node sync-sdk.js <Kuai 仓库的 plugins/sdk>");
  process.exit(2);
}
const plugins = path.join(__dirname, "plugins");
let changed = 0;
/** 内容不一样才写；行尾一律 \n。 */
function put(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text) return;
  fs.writeFileSync(file, text);
  changed++;
}
for (const name of fs.readdirSync(path.join(__dirname, "sdk"))) {
  const text = fs.readFileSync(path.join(from, name), "utf8").replaceAll("\r\n", "\n");
  put(path.join(__dirname, "sdk", name), text);
  if (!["kuai.js", "kuai.py", "jsonl.js"].includes(name)) continue;
  for (const plugin of fs.readdirSync(plugins)) {
    const copy = path.join(plugins, plugin, name);
    if (fs.existsSync(copy)) put(copy, text);
  }
}
console.log(`换了 ${changed} 个文件`);
