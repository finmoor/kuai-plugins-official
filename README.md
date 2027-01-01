# Kuai 官方插件

[English](README.en.md)

[Kuai](https://github.com/finmoor/kuai) 的官方插件源。Kuai 3.0.0 起内置了这个地址，不用添加：

- 电脑版、网页：「管理此主机 › 插件 › 插件库」
- 手机：主机页的「插件 › 插件库」
- 命令行：`kuai plugin search`，`kuai plugin add <名字>`

## 有哪些

| 插件 | 做什么 |
|---|---|
| [antigravity-agent](plugins/antigravity-agent) | 在对话中使用 Antigravity CLI |
| [archive](plugins/archive) | 将压缩包作为目录浏览 |
| [codebuddy-agent](plugins/codebuddy-agent) | 在对话中使用 CodeBuddy Code |
| [copilot-agent](plugins/copilot-agent) | 在终端中使用 GitHub Copilot CLI |
| [disk-watch](plugins/disk-watch) | 磁盘将满时通知 |
| [docker-reach](plugins/docker-reach) | 将 Docker 容器作为主机管理 |
| [docker-runner](plugins/docker-runner) | 在 Docker 容器中运行 AI 程序和命令 |
| [docker-shell](plugins/docker-shell) | 在「远程」页打开容器的 shell，容器中不安装 Kuai |
| [export-html](plugins/export-html) | 将对话导出为网页 |
| [ftp](plugins/ftp) | 在「远程」页连接 FTP 服务器，浏览和传输文件，支持 TLS |
| [git-publish](plugins/git-publish) | 定时任务运行后，提交改动、推送并创建合并请求 |
| [github](plugins/github) | 查看和创建 GitHub 拉取请求，查看提交的检查 |
| [gitlab](plugins/gitlab) | 查看和创建 GitLab 合并请求，查看提交的检查 |
| [http-api](plugins/http-api) | 将会话状态和常用操作提供给灯、按键、屏幕和脚本 |
| [http-check](plugins/http-check) | 定时检查网址能否访问、返回的内容是否正确 |
| [http-trigger](plugins/http-trigger) | 收到 HTTP 请求时运行定时任务 |
| [issue-links](plugins/issue-links) | 识别终端、对话和提交说明中的工单号、#12 和提交号 |
| [keepassxc](plugins/keepassxc) | 从 KeePassXC 数据库获取密码 |
| [kimi-agent](plugins/kimi-agent) | 在终端中使用 Kimi Code CLI |
| [mention-git](plugins/mention-git) | 在输入框中用 @ 引用提交、分支和标签 |
| [notebook](plugins/notebook) | 预览 Jupyter 笔记本 |
| [ntfy](plugins/ntfy) | 通过 ntfy 发送通知 |
| [nushell](plugins/nushell) | 在 Nushell 终端中运行命令、识别提示符 |
| [onepassword](plugins/onepassword) | 从 1Password 获取密码 |
| [opencode-budget](plugins/opencode-budget) | 显示 OpenCode 本月花费占预算的比例 |
| [permalink](plugins/permalink) | 复制文件、仓库、提交和分支的网页链接 |
| [pi-agent](plugins/pi-agent) | 在对话中使用 pi |
| [prompts](plugins/prompts) | 保存常用的提示词，插入会话的输入框 |
| [qwen-agent](plugins/qwen-agent) | 在终端中使用 Qwen Code |
| [rdp](plugins/rdp) | 在「远程」页连接 Windows 远程桌面：画面、键盘、鼠标、声音、剪贴板 |
| [remember](plugins/remember) | 把对话中的一条消息记到项目记忆 |
| [session-stats](plugins/session-stats) | 在会话详情中按目录统计尚未推送的改动 |
| [sqlite](plugins/sqlite) | 预览 SQLite 数据库：结构和各表的前 200 行 |
| [tailscale-hosts](plugins/tailscale-hosts) | 列出 Tailscale 网络中的主机 |
| [team-kit](plugins/team-kit) | 让各家 AI 程序检索团队文档、了解团队规范 |
| [telnet](plugins/telnet) | 在「远程」页连接 Telnet 设备和服务 |
| [todo](plugins/todo) | 待办列表，按仓库分组 |
| [vnc](plugins/vnc) | 在「远程」页连接 VNC 远程桌面：画面、键盘、鼠标、剪贴板 |
| [web-page](plugins/web-page) | 将网页添加到标题栏，经此主机访问 |
| [worklog](plugins/worklog) | 统计各仓库每天 AI 工作和等待您的时长 |
| [wsl-reach](plugins/wsl-reach) | 将 WSL 发行版作为主机管理 |

## 改一个、加一个

`plugins/` 里一个目录一个插件：

- `plugin.toml`：清单。目录名和里面的 `name` 一样。
- `README.md`：介绍，写给用的人看，不写大标题。
- `CHANGELOG.md`：每版一节 `## 1.0.0 · 2026-12-22`，新的在上。最上面的版本和清单的 `version` 一样。
- `test.js`（或 `test.py`）：起插件用 `sdk/stand.js`。

怎么写见 Kuai 的[插件开发文档](https://github.com/finmoor/kuai/blob/main/plugins/README.md)；清单第一行括号里的 `plugins/docs/…` 是那个仓库里的。

```sh
node --test test.js plugins/*/test.js   # 测试；Python 写的：python -B plugins/sqlite/test.py
kuai plugin check .                     # 逐个核对清单，起一次看代码接没接上
kuai plugin dev plugins/todo            # 开发模式：直接运行目录里的代码
```

- 推到 `main` 就是发布：Kuai 一天看一次，内容变了就提示有新版。
- 用的人看得出的改动要加版本、写更新记录。用的人更新以后都要重新确认，零碎的攒着一起合。
- `sdk/` 是开发包的拷贝，源头是 Kuai 仓库的 `plugins/sdk`：先改那边，再 `node sync-sdk.js <Kuai 仓库的 plugins/sdk>`，各个插件里的一起换。

## 自己的插件仓库

不用合进这里。照同样的摆法建一个 git 仓库，别人在插件库的「插件源…」里添加它的地址，或者 `kuai plugin source add <用户>/<仓库>`，就能搜索、安装、更新里面的插件。见[插件源](https://github.com/finmoor/kuai/blob/main/plugins/README.md#插件源)。

## 许可证

Copyright © 2026 Finn。按 [GNU GPL 3.0](LICENSE) 或更高版本发布。另外：

- `sdk/` 和各个插件里的 `kuai.js`、`kuai.py`、`jsonl.js` 是 [MIT](sdk/LICENSE)。
- `plugins/vnc/page/novnc/` 是 [noVNC](https://github.com/novnc/noVNC)，[MPL 2.0](plugins/vnc/page/novnc/LICENSE.txt)。
