# Official Kuai plugins

[中文](README.md)

The official plugin source of [Kuai](https://github.com/finmoor/kuai). Its address is built into Kuai since 3.0.0, so there is nothing to add:

- Desktop and web: “Manage this host › Plugins › Library”
- Phone: “Plugins › Library” on the page of a host
- Command line: `kuai plugin search`, `kuai plugin add <name>`

## Plugins

| Plugin | What it does |
|---|---|
| [antigravity-agent](plugins/antigravity-agent) | Use Antigravity CLI in chats |
| [archive](plugins/archive) | Browse archives as folders |
| [codebuddy-agent](plugins/codebuddy-agent) | Use CodeBuddy Code in chats |
| [copilot-agent](plugins/copilot-agent) | Use GitHub Copilot CLI in terminals |
| [disk-watch](plugins/disk-watch) | Notifies you when a disk is almost full |
| [docker-reach](plugins/docker-reach) | Manage Docker containers as hosts |
| [docker-runner](plugins/docker-runner) | Run AI programs and commands in a Docker container |
| [docker-shell](plugins/docker-shell) | Opens a shell in a container from the Remote page, without installing Kuai in it |
| [export-html](plugins/export-html) | Exports chats as web pages |
| [ftp](plugins/ftp) | Connects to FTP servers from the Remote page to browse and transfer files, with TLS support |
| [git-publish](plugins/git-publish) | After a task runs, commits its changes, pushes them and opens a pull request |
| [github](plugins/github) | Lists and creates GitHub pull requests, and shows the checks of commits |
| [gitlab](plugins/gitlab) | Lists and creates GitLab merge requests, and shows the checks of commits |
| [http-api](plugins/http-api) | Exposes session status and common actions to lights, buttons, displays, and scripts |
| [http-check](plugins/http-check) | Checks on a schedule that a URL responds with the right content |
| [http-trigger](plugins/http-trigger) | Runs tasks when an HTTP request arrives |
| [issue-links](plugins/issue-links) | Recognizes ticket keys, #12 and commit hashes in terminals, chats and commit messages |
| [keepassxc](plugins/keepassxc) | Gets passwords from a KeePassXC database |
| [kimi-agent](plugins/kimi-agent) | Use Kimi Code CLI in terminals |
| [mention-git](plugins/mention-git) | Refer to commits, branches and tags with @ in the message box |
| [notebook](plugins/notebook) | Previews Jupyter notebooks |
| [ntfy](plugins/ntfy) | Sends notifications through ntfy |
| [nushell](plugins/nushell) | Runs commands and recognizes the prompt in Nushell terminals |
| [onepassword](plugins/onepassword) | Gets passwords from 1Password |
| [opencode-budget](plugins/opencode-budget) | Shows OpenCode spending this month against a budget |
| [permalink](plugins/permalink) | Copies web links to files, repositories, commits and branches |
| [pi-agent](plugins/pi-agent) | Use pi in chats |
| [prompts](plugins/prompts) | Save the prompts you reuse and insert them into a session's input box |
| [qwen-agent](plugins/qwen-agent) | Use Qwen Code in terminals |
| [rdp](plugins/rdp) | Connects to Windows Remote Desktop from the Remote page: screen, keyboard, mouse, sound, and clipboard |
| [remember](plugins/remember) | Saves a message from a chat to project memory |
| [session-stats](plugins/session-stats) | Totals unpushed changes per directory in the session details |
| [sqlite](plugins/sqlite) | Previews SQLite databases: the structure and the first 200 rows of each table |
| [tailscale-hosts](plugins/tailscale-hosts) | Lists the hosts in your Tailscale network |
| [team-kit](plugins/team-kit) | Lets every AI program search your team's docs and know your team's rules |
| [telnet](plugins/telnet) | Connects to Telnet devices and services from the Remote page |
| [todo](plugins/todo) | A to-do list grouped by repository |
| [vnc](plugins/vnc) | Connects to VNC remote desktops from the Remote page: screen, keyboard, mouse, and clipboard |
| [web-page](plugins/web-page) | Adds a web page to the title bar, reached through this host |
| [worklog](plugins/worklog) | Tracks how long AI worked and waited for you, per repository and day |
| [wsl-reach](plugins/wsl-reach) | Manage WSL distributions as hosts |

## Change or add one

Each directory in `plugins/` is one plugin:

- `plugin.toml`: the manifest. The directory has the same name as its `name`.
- `README.md`: the introduction, written for users, without a top-level heading.
- `CHANGELOG.md`: one section per version, `## 1.0.0 · 2026-12-22`, newest first. The top version is the same as `version` in the manifest.
- `test.js` (or `test.py`): starts the plugin with `sdk/stand.js`.

How to write a plugin is in Kuai's [plugin documentation](https://github.com/finmoor/kuai/blob/main/plugins/README.md) (in Chinese); the `plugins/docs/…` in the first line of each manifest is in that repository.

```sh
node --test test.js plugins/*/test.js   # Tests; for the Python one: python -B plugins/sqlite/test.py
kuai plugin check .                     # Check every manifest, and start each plugin once to see that its code matches
kuai plugin dev plugins/todo            # Development mode: run the code in the directory
```

- Pushing to `main` publishes: Kuai looks once a day, and offers an update when the content has changed.
- Raise the version and add to the changelog for every change users can notice. Users confirm a plugin again after every update, so collect small changes and merge them together.
- `sdk/` is a copy of `plugins/sdk` in the Kuai repository. Change it there first, then run `node sync-sdk.js <plugins/sdk in the Kuai repository>`, which also replaces the copies in the plugins.

## Your own plugin repository

It does not have to be merged here. Lay out a git repository the same way; others add its address under “Plugin sources…” in the library, or with `kuai plugin source add <user>/<repository>`, and can then search, install and update its plugins. See [plugin sources](https://github.com/finmoor/kuai/blob/main/plugins/README.md#插件源) (in Chinese).

## License

Copyright © 2026 Finn. Licensed under the [GNU GPL 3.0](LICENSE) or later, except:

- `sdk/`, and `kuai.js`, `kuai.py` and `jsonl.js` in each plugin, are under the [MIT license](sdk/LICENSE).
- `plugins/vnc/page/novnc/` is [noVNC](https://github.com/novnc/noVNC), under the [MPL 2.0](plugins/vnc/page/novnc/LICENSE.txt).
