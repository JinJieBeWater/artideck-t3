# Artideck × T3 Code

让 Artideck 的反馈回到 T3 Code 线程。

在 T3 Code 线程里让 agent 用 Artideck 出画板、文档或验收单后，你在页面上留的评论、选的方案和回答的问题，会作为一条新消息送回这个线程，agent 接着往下做。Claude、Codex、Pi 和 Antigravity 线程都支持。

## 需要

- macOS，或带 systemd 的 Linux
- Node.js 22 或更高版本
- [Artideck](https://artideck.dev) 和 T3 Code

## 安装

1. 克隆本仓库。
2. 在 `~/.config/ryugi/config.json` 里加一个 `t3` 宿主，把 `command` 换成你克隆的位置：

   ```json
   {
     "hosts": {
       "t3": {
         "env": "T3CODE_THREAD_ID",
         "agent": "T3 Code",
         "command": ["<artideck-t3 目录>/artideck-t3"],
         "timeoutMs": 45000
       }
     }
   }
   ```

3. 在平时启动 agent 的那个终端里，装上常驻进程：
   - macOS 运行 `./launchd.sh`。
   - Linux 运行 `./systemd.sh`。没有桌面登录的机器，先运行一次 `loginctl enable-linger`。

   常驻进程会记下这个终端的 `PATH`。以后改了 `PATH`，重新运行一次。

一分钟内生效，T3 不用重启。

## 使用

在 T3 线程里照常使用 Artideck。agent 用 Artideck 打开页面时会登记这个线程，之后页面上的反馈都会送到这里。线程归档或删除后就不再接收。

T3 自带的终端也会被当成 T3 线程，在里面手动启动的 agent，反馈会送到对应的线程。想让它们按普通的 Claude、Codex 会话处理，在 `~/.zshrc` 里加上：

```zsh
if [[ $TERM_PROGRAM == t3code ]]; then
  for c in claude codex pi agy; do
    functions[$c]="env -u T3CODE_THREAD_ID $c \"\$@\""
  done
  unset c
fi
```

## 出问题时

- macOS 的日志在 `~/Library/Logs/artideck-t3.log`，Linux 用 `journalctl --user -u artideck-t3` 查看。
- 反馈一直送不到、报 `ServerOwnsDatabaseError` 时，是默认使用的 `~/.t3/bin/t3` 和正在运行的 T3 版本不一致。把配置里的 `command` 改成 `["/usr/bin/env", "T3CODE_CLI_PATH=<和 T3 同版本的 t3>", "<artideck-t3 目录>/artideck-t3"]`。

## 卸载

运行 `./launchd.sh uninstall` 或 `./systemd.sh uninstall`，再从配置里删掉 `t3` 宿主。
