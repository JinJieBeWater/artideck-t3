# Artideck × T3 Code

把 Artideck 产物上的反馈送回 T3 Code 线程。人在 Artideck 查看器里留评论、提交一轮选项或回答问题后，运行过 `adeck start` 的那个 T3 线程会收到一条唤醒消息。

需要 macOS 或带 systemd 的 Linux、Node.js 22+、Artideck 1.115.1+（数据目录是 `~/.artideck`）和 T3 Code。Linux 支持来自社区反馈，维护者只在 Docker 里跑过测试。

## 安装

1. 在 `~/.config/ryugi/config.json` 里加一个自定义宿主：

   ```json
   {
     "hosts": {
       "t3": {
         "env": "T3CODE_THREAD_ID",
         "agent": "T3 Code",
         "command": ["/Users/<you>/my/tools/artideck-t3/artideck-t3"],
         "timeoutMs": 45000
       }
     }
   }
   ```

2. 装上常驻进程：macOS 运行 `./launchd.sh`，Linux 运行 `./systemd.sh`。卸载时加 `uninstall`。

配置一分钟内生效，T3 和 provider 都不用重启。T3 给 Claude、Codex、Pi 和 Antigravity 线程都设了 `T3CODE_THREAD_ID`，四种 provider 走同一条路。

T3 也给自己的终端设了 `T3CODE_THREAD_ID`，用来把终端里 dev server 的端口归到线程。在那里手动启动的 agent 会被当成 T3 线程，反馈也送到那个线程。要让这些 agent 按原生宿主处理，在 `~/.zshrc` 里加：

```zsh
if [[ $TERM_PROGRAM == t3code ]]; then
  for c in claude codex pi agy; do
    functions[$c]="env -u T3CODE_THREAD_ID $c \"\$@\""
  done
  unset c
fi
```

`timeoutMs` 要大于 30 秒。`deliver.cjs` 最多调用三次 `t3`，每次最多等 10 秒。Artideck 默认 15 秒就杀掉命令再投一次，已经送达的反馈会重复出现。

## 投递

Artideck 每有一条反馈就运行一次 [deliver.cjs](deliver.cjs)，stdin 是事件 JSON。

- 用 `t3 thread send` 把 `wakeMessage` 发到 `session` 指定的线程。线程忙时，T3 把消息排到下一轮。T3 返回 `started`、`queued`、`steered` 或 `restarted` 时，退出 0。
- 线程已归档、已收尾（settled）或已删除时，退出 10，Artideck 随即退订。
- 发送失败时，先看线程最新一条用户消息。它就是这条反馈，说明发送其实成功了，按送达处理；否则退出 1，由 Artideck 退避重试。

T3 CLI 的路径取 `T3CODE_CLI_PATH`，数据目录取 `T3CODE_HOME`，默认是 `~/.t3`。默认的 `~/.t3/bin/t3` 跑的是桌面版自带的 CLI，它和正在运行的 T3 server 版本不一致时会拒绝打开数据库（`ServerOwnsDatabaseError`），投递就一直失败。这时把 `T3CODE_CLI_PATH` 指向和 server 同版本的 CLI，比如在宿主配置里写 `"command": ["/usr/bin/env", "T3CODE_CLI_PATH=<同版本的 t3>", "<path>/artideck-t3"]`。

## 常驻进程

`./launchd.sh` 装的是 launchd 任务 `dev.artideck-t3.serve`，它运行 [serve.cjs](serve.cjs)。任务开机启动，退出后自动拉起，日志在 `~/Library/Logs/artideck-t3.log`。

`./systemd.sh` 装的是 systemd 用户服务 `artideck-t3.service`，行为相同，日志用 `journalctl --user -u artideck-t3` 看，投递日志在 `~/.local/state/artideck-t3/events.jsonl`。用户服务随登录会话启停，没有桌面会话的机器要先 `loginctl enable-linger`。

`launchd.sh` 把运行它的 shell 的 `PATH` 写进任务，watcher 和 agent 会话用同一套方式找 `node`（比如 mise shims），升级 node 或项目各用各的版本时都不用重装。Artideck 发现启动 hub 的 node 路径和正在运行的 hub 不同就会替换 hub；watcher 要是用别的 node，就会和 agent 会话轮流重启 hub，打开的页面跟着断开。所以要在平时开 agent 的那个终端里运行 `./launchd.sh`（Linux 是 `./systemd.sh`），改了 shell 的 `PATH` 之后重新运行一次。

Artideck 自己的做法是让 `adeck start` 为每个会话拉起一个脱离 agent 进程树的 watcher，由它持有 hub 连接。Claude CLI 退出后它还活着（Artideck 1.123.0 实测），但重启电脑后就没了，Artideck 也不会再拉起它。没有连接，反馈就一直留在 hub 里。

serve.cjs 为每个自定义宿主的订阅运行一个 Artideck 自己的 watcher（`adeck-hook watch cmd`，1.116.0 及以前叫 `ryugi-hook`）。这些 watcher 是 serve.cjs 的子进程。每个会话同一时间只有一个 watcher，`adeck start` 拉起的那个还活着时，serve 起的会立刻退出，等它退出后再接管。连接 hub、投递、重试和退订都由 watcher 完成，hub 没在运行时 watcher 会启动它。

线程归档、收尾或删除后，Artideck 要等下一条反馈投递时才发现并退订；没有新反馈的线程会一直挂着订阅。所以 serve 每 10 分钟用 `t3 thread show` 问一次每个 T3 订阅的线程，已归档、已收尾或已删除就不为它起 watcher，并用 `adeck-hook cmd-stop` 结束 `adeck start` 为它拉起的那个，线程重新打开后再起；T3 答不上来时照常保留。

订阅被 Artideck 删掉后，`adeck start` 拉起的那个 watcher 不会跟着退出，会一直跑到重启电脑（实测有的跑了 5 天，还用着旧版 hook）。serve 每次同步时会检查 `~/.cache/ryugi/cmd-comment-watch/workers/<宿主>/` 下的 worker 文件，把没有对应订阅、且存在超过一分钟的那些用 `cmd-stop` 结束掉。

serve.cjs 依赖 Artideck 的内部实现，Artideck 升级后可能失效。升级后看一眼 `~/Library/Logs/artideck-t3.log`，watcher 反复重启就是出了问题。

会话被线程里 `adeck start` 拉起的 watcher 占着时，serve 不再反复拉起自己的：它读 Artideck 的 worker 文件，记录的 PID 还活着、且跑的是当前的宿主命令，就记一行 `is held by agent-started watcher <pid>`，每 2 秒查一次那个 PID，它退出后立刻接管。占着的 watcher 跑的是旧命令时照样拉起，让 Artideck 用新命令替换它。没人占着却连续 8 次一启动就退出，说明 watcher 本身坏了（比如 Artideck 升级后不兼容），serve 记一行 `giving up` 后停手，等宿主配置变了、Artideck 升级或 serve 重启再试。

哪天 Artideck 在开机后自己为订阅拉起 watcher，并在线程结束时退订，这个常驻进程就可以卸掉。

## 升级 Artideck 之后

serve 用的 watcher 取自 `adeck update` 管理的插件（`~/.local/share/ryugi/install/plugins/`；只装了 Claude Code 时是 `~/.claude/skills/adeck` 或 `adeck-lite`），按插件版本找 `~/.artideck/hook/<版本>/adeck-hook`。Artideck 2.3 起每天在空闲时自动升级，CLI、hook 和各宿主插件一起换。

正在运行的 watcher 不会自己换成新版本。serve 每分钟检查一次插件版本，发现变了就结束每个订阅的 watcher（包括 `adeck start` 拉起的那个），再用新版重新起，一分钟左右完成，不用重启 serve。`ps` 里 watcher 的进程名带的版本号（如 `Artideck watch-comments (2.3.11)`）不一定是实际版本，要用 `lsof -p <pid>` 看它跑的是哪个 `adeck-hook`。

从 Ryugi 时代的版本升级时（实测 1.108.7），旧更新器装不上新包，要用 `npx artideck install --mode <原来的模式> --harness <原来的 harness>` 重装一次。升级前启动的旧 watcher 还在 `~/.ryugi` 里找 hub，却一直占着会话；结束它们后，serve 一分钟内接管。

## 开发

运行 `npm test`。测试用假的 T3 CLI、hub 和 watcher，不碰本机的 Artideck 和 T3。在 Linux 上跑一遍：`docker run --rm -v "$PWD":/src:ro node:22 sh -c 'cp -r /src /app && cd /app && npm test'`。
