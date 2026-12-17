---
name: remote-hand
description: 在另一台已配对电脑上用本地镜像改源电脑的项目：安装本机助手、建镜像、同步与处理冲突、测试构建和 Git 回源电脑执行。
---

**名词。** 源电脑：放真实 Git 项目、凭据，跑所有测试、构建、Git 的电脑。镜像电脑：在本地镜像里改代码的电脑。一台电脑可以同时是两者。

1. **安装本机助手**（每台电脑一次）。调用 `hand_setup({})`。它安装常驻助手，并打开 10 分钟的面板认领窗口。然后告诉用户两件事：在插件设置里手动保存「本机助手地址」`http://127.0.0.1:43813`（只能用户自己保存，`change_settings` 改不了）；10 分钟内在「远程助手」面板点「检查本机助手」。面板显示「本机 · 设备名」即就绪。提示认领窗口已关闭时，再调用一次 `hand_setup`。插件升级后助手会在首次调用 `hand_*` 时自动修复。禁止在聊天、命令或日志里传递令牌。
2. **配对**只能由用户在源电脑面板上完成：点「配对电脑」，选对方，必须自己选信任档。
   - 完全信任：对方可镜像任意 Git 项目，并在源电脑执行任意命令。
   - 按项目授权：只能镜像列出的项目，执行命令要逐个项目打开。
   两台电脑都要从同一 GitHub 来源安装并启用本插件。agent 不替用户选信任档。
3. **建镜像**（镜像电脑）。调用 `hand_mirror({handRoot, peer?, name?})`。`handRoot` 是源电脑上的项目根绝对路径。它会等首次拉取完成，返回镜像目录。再用 Kettu 的 `register_project` 把镜像目录注册为项目，之后在该项目开会话。用户也可以在面板「镜像一个项目」里从源电脑的项目列表直接选。同一项目需要并行的第二份镜像时传 `name`。
4. **在镜像里工作。** 用原生工具读写文件。同步是自动的：会话开始和用户发消息时拉取，每轮结束时双向同步。
   - 开工先 `hand_sync({direction:'pull'})`。
   - 跑测试或把工作派给源电脑前，先 `hand_sync({direction:'push'})`。
   - 只同步文本文件。二进制只在源电脑：看图用 `hand_view({path})`，新增或替换二进制用 `hand_exec` 在源电脑完成。
   - 镜像里的 `.git` 和 `CLAUDE.local.md` 是镜像专用的，不同步。不要在镜像里 git commit 或切分支。
5. **检查和冲突。**
   - `hand_status({})` 列出 push、pull、conflict、notWritten 和原因。
   - `hand_diff({path})` 看三方差异。
   - 冲突由你处理，不必逐个找用户确认：`hand_resolve({path, keep:'mirror'|'hand'|'content', content?})`。合并两边时用 `content` 写入合并后的全文。
   - notWritten 不会写回：`binary`、`symlink`、`ignored`、`untracked_delete` 和 `too_large`（单文件超过 16 MiB）。确实需要改的，用 `hand_exec` 在源电脑处理。
6. **命令。** 测试、构建、Git 一律用 `hand_exec({command, cwd?, timeoutMs?})`，在源电脑真实项目根以登录 shell 执行。`cwd` 只能是根内相对目录。不传环境变量或密钥。命令不要求两端一致；需要源电脑看到镜像的改动时，先 push。
   - 要求的权限：完全信任，或该项目已开「允许执行命令」。不可用时向用户报告，禁止回退到镜像电脑执行。
   - 默认等 500 ms，超时 5 分钟，`timeoutMs` 最长 30 分钟。仍在运行时用 `hand_wait({job, waitMs:2000, ...next})` 续读。`truncated` 时另看 `stdoutTail` 和 `stderrTail`。
   - 取消只用 `hand_cancel({job})`。断线后先 `hand_jobs({})` 找回 job 再 `hand_wait`，不要重跑。`unknown` 表示无法确认结果，先核对源电脑实际状态。
7. **派发。** `hand_info({})` 给出源电脑的 `hostId` 和 `handRoot`。派会话到源电脑用 `start_session({host: hostId, project: handRoot, ...})`，先 push。首条消息写明：改动已同步到源电脑真实项目，直接在那里工作。派给本机其他 agent 时用同一个镜像目录，由同步负责回传。
8. **连接问题。** `hand_*` 报连接失败时，先调用原生工具 `kettu_remote_hand__ensure_tunnel({})`，再重试一次。仍失败就让用户打开「远程助手」面板，看对方电脑是否在线、自检是否通过。不要绕过权限。
