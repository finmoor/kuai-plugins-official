Claude Code、Codex 等 AI 程序在对话中检索团队的文档，并了解团队规范。

## 使用

1. 在插件设置中填写文档目录，例如团队手册的仓库
2. 新建会话，直接提问，例如「按我们的部署流程发布」

检索目录中的 Markdown 和纯文本文件，只读取，不修改。附带的技能告诉 AI 程序何时检索。在「管理此主机」的「MCP」和「技能」中可按程序关闭。

## 团队规范

在文档目录中放一个 `rules.md`，写每个会话都需要了解的事项，例如分支命名、提交要求。它的内容加在每个 AI 会话的开头，最多 1000 token，超过时不加入。

## 团队目录

在文档目录中放一个 `catalog.json`，列出团队使用的技能和 MCP 服务。添加技能、MCP 服务时，可以从「团队目录」中搜索：

```json
{
  "skills": [
    { "name": "release", "about": "发布新版本", "git": "https://git.example.com/team/skills", "path": "release" }
  ],
  "servers": [
    {
      "name": "Team DB",
      "about": "只读查询业务库",
      "version": "1.2.0",
      "server": { "command": "npx", "args": ["-y", "@team/db-mcp@1.2.0"], "env": { "DB_TOKEN": "${DB_TOKEN}" } },
      "vars": [{ "name": "DB_TOKEN", "about": "在内网的「令牌」页申请", "secret": true }]
    }
  ]
}
```

各项的写法见 [Kuai 的插件文档](https://github.com/finmoor/kuai/blob/main/plugins/docs/catalog.md)。
