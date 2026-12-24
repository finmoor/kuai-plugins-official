// 整个仓库的规矩：各个插件的文件齐不齐、说的是不是一回事，开发包的拷贝是不是一样。
//   node --test test.js
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const text = (...at) => fs.readFileSync(path.join(__dirname, ...at), "utf8").replaceAll("\r\n", "\n");
const names = fs.readdirSync(path.join(__dirname, "plugins")).sort();
/** 清单里整个插件的一项（写在第一个方括号前面）。 */
const said = (name, key) => {
  const [head] = text("plugins", name, "plugin.toml").split(/^\[/m);
  return head.match(new RegExp(`^${key} = "(.*?)"`, "m"))?.[1];
};

for (const name of names) {
  test(name, () => {
    assert.equal(said(name, "name"), name, "目录名和清单的 name 不一样");
    assert.ok(said(name, "about") && said(name, "about_en"), "清单没写 about、about_en");
    const [, version] = text("plugins", name, "CHANGELOG.md").match(/^## (\S+) · \d{4}-\d{2}-\d{2}$/m) ?? [];
    assert.equal(version, said(name, "version"), "更新记录最上面的版本和清单的不一样");
    assert.doesNotMatch(text("plugins", name, "README.md"), /^# /m, "介绍里不写大标题");
    for (const file of ["kuai.js", "kuai.py", "jsonl.js"]) {
      if (!fs.existsSync(path.join(__dirname, "plugins", name, file))) continue;
      assert.equal(text("plugins", name, file), text("sdk", file), `${file} 和 sdk/ 里的不一样`);
    }
    for (const [readme, about] of [["README.md", "about"], ["README.en.md", "about_en"]]) {
      const row = `| [${name}](plugins/${name}) | ${said(name, about)} |`;
      assert.ok(text(readme).includes(row), `${readme} 的表里没有它，或介绍和清单的 ${about} 不一样`);
    }
  });
}
