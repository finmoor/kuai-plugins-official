通过 HTTP 将 AI 会话的状态提供给灯、按键、屏幕、家庭自动化和脚本，也可以停止对话、发送消息、运行定时任务。等待确认的操作只能在 Kuai 中处理。

## 使用

1. 在插件的设置中填写口令
2. 查看状态：

```sh
curl -H "Authorization: Bearer <口令>" http://127.0.0.1:8796/state
```

默认仅接受此主机上的请求，且只能查看。需要时在设置中开启：

- 允许局域网中的设备访问：传输不加密，仅在可信的网络中开启。Windows 可能询问是否允许 Node.js 通过防火墙
- 允许控制：停止对话、发送消息、运行定时任务。对话可以运行命令，请勿泄露口令

## 不写代码：状态变化时请求网址

在设置中分别填写有会话等待确认、有会话在工作、全部空闲时要请求的网址，每行一个。请求失败会重试，直到状态再次变化。

- WLED 灯：先在灯上保存三个预设，再填写 `http://<灯的地址>/win&PL=1`，数字为预设编号
- Home Assistant：新建自动化，触发器选择 Webhook，再填写 `http://<地址>:8123/api/webhook/<Webhook ID>`；在自动化中用 `trigger.json.state` 取状态

请求附带的内容：

```json
{"state": "waiting", "waiting": 1, "running": 2, "idle": 3, "asleep": 0, "host": "dev",
 "sessions": [{"id": "t12", "host": "dev", "name": "修登录", "program": "claude", "cwd": "/home/me/app",
   "state": "waiting", "since": "2026-12-25T01:20:00.000Z", "seconds": 0}]}
```

## 接口

| | |
|---|---|
| `GET /state` | 合并后的状态和各状态的会话数。`state` 依次取：有会话等待确认为 `waiting`，有会话在工作为 `running`，否则为 `idle` |
| `GET /sessions` | 各会话的状态。`state` 另有 `asleep`（已休眠）；`since` 是进入该状态的时间，`seconds` 是已过的秒数 |
| `GET /events` | 保持连接，持续推送（Server-Sent Events）。先推送当前的全部，之后有变化时推送：`state` 同 `/state`，`session` 是一个会话，结束的 `state` 为 `closed` |
| `GET /quota` | 订阅额度 |
| `GET /tasks` | 定时任务 |
| `POST /sessions/<会话>/cancel` | 停止对话的当前一轮。等待确认的无法停止，请到 Kuai 中处理 |
| `POST /sessions/all/cancel` | 停止全部在工作的对话。`stopped` 是已停止的，`failed` 是未能停止的和原因 |
| `POST /sessions/<会话>/send` | 向对话发送消息，内容为文字，或 `{"text": "…"}`。普通终端不接受 |
| `POST /tasks/<任务>/run` | 立即运行定时任务 |

- `<会话>`、`<任务>` 是编号，或不重复的名称（需进行 URL 编码）
- 只包含运行 AI 程序的会话
- 出错时返回 `{"error": "…"}`：401 口令错误，403 未开启控制，404 不存在，409 名称重复或不是对话，502 Kuai 未能完成

发送消息、运行任务：

```sh
curl -X POST -H "Authorization: Bearer <口令>" -d "继续" http://127.0.0.1:8796/sessions/t12/send
curl -X POST -H "Authorization: Bearer <口令>" http://127.0.0.1:8796/tasks/task1798049299394/run
```

## 其他主机

在设置的「高级选项」中填写主机名称后，这些主机上的会话一并计入，编号为 `<主机>:<编号>`。
