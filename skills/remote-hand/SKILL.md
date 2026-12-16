---
name: remote-hand
description: 在镜像端准备常驻或独立任务，按基线核对差异、刷新、按授权写回源项目或在可信 Hand 执行命令。
---

1. 先核对源电脑 Hand 和镜像电脑 Brain。两端先在 Kettu 配对。首次双击包顶层 RemoteHand.command，各自填本机 apiToken，搜索「远程助手」互选一次。Hand 从真实根生成邀请，Brain 只在接入表单粘贴，默认常驻。禁止在聊天、命令、设置或日志中传递邀请码、密钥。旧安装优先将完整包放回原来源，在 Kettu「重新载入」后再启动新版助手，按能力判断同版差异。停用旧插件仍占用同名 Skill。预览提示跳过时先停止，按 README「同版升级与换机」核对来源。换来源前保留助手私有目录和数据，由用户确认可接受丢失插件私有设置后移除旧插件，再安装或重新载入新来源，重新授权并核实 Skill、MCP 和脚本。已有项目无需重新配对。
2. 两端分别启动助手。auto on 仅允许已授权目录中的 CLI 或 MCP 按需启动本机助手。打开面板、新开会话或调用原生工具 kettu_remote_hand__ensure_tunnel({}) 唤醒本机隧道。mapped 只说明映射存在。打开面板核实助手和项目双向认证。接入中断先核对源端是否提交，已提交用恢复绑定，未提交取消邀请后再生成。paused 时停止，交由用户手动恢复。暂停仅关闭本机映射，对端权限和运行中的命令保持不变。retry 遵循退避。遇到残留锁或 socket，提示人工核实，禁止接管。
3. 日常接续推荐 persistent，在 Hand 真实根、Brain 主仓根或精确授权控制目录调用 hand_prepare。复用不会自动拉取，接续前用 hand_status 和 hand_refresh 核对源项目变化。委派新任务用 isolated（CLI/MCP 默认），从源项目当前快照独立建树。面板中两种模式可同时使用，无需改变默认绑定。已有任务可直接继续。
4. 核对 project、完整 task、mode、path、rev。Hand 列表中的远端路径只供展示，使用前在 Brain 核实。额度用完时，用户可在 Brain 的原镜像路径用本地模式新开普通主会话。获授权的顶层会话可双向派发，先用 list_targets、list_agents 核实目标和权限，再用 start_session。派往 Brain 时用已核实的镜像路径，省略 worktree。反向派往 Hand 须核对真实项目和授权范围。子会话不得再次派发。跨机首条消息直接附任务详情的派发说明，明确先 hand_status、按授权审阅写回、测试构建和 Git 用 hand_exec 在源电脑执行，不可用就报告，禁止回退在镜像机执行。不要在镜像提交或切分支。
5. 其余工具在 Hand 项目根传 task，在 Brain 任务路径省略 task。先 hand_status。冲突保留双方文件，人工合并。删除、改名、分支漂移、不可靠读取时停止。仅常驻可 hand_refresh，检查 written 和剩余 changes。
6. 用 hand_diff 按明确相对路径审阅。仅按用户授权对 ready 项调用 hand_apply，传相同 paths 和 review，再复查 hand_status。面板冲突优先，每页 100 项，单文件确认。过期必须重新检查。响应超过 256 KiB、预览超过 20,000 字符或确认无法完整显示时，改用 CLI 分路径完整核对。普通文本单文件与单批写回各限 4 MiB，禁止依据截断结果写回。
7. hand_run 只传预设 command 名称。仅在 Hand 已为绑定项目开启 trustedExec 时用 hand_exec({command}) 运行本机登录 shell，无需逐条审批。已有项目由用户在源电脑双击入口选 s、项目编号并确认一次，允许以源电脑用户权限执行任意命令。再次选择已授权项目可确认关闭，回车不改变。源电脑本机也可用 node src/cli.mjs setup hand --trust <project> 或 --untrust <project>。项目有命令运行时先等完成或按授权取消，再关闭。禁止绕过。默认真实根，仅可选根内相对 cwd，不传环境、密钥或 Agent 凭据。命令能修改真实项目。执行前须核对同步范围内容一致，遇差异回到第 5、6 步，不自动写回或刷新。
8. hand_exec 默认等 500 ms、超时 5 分钟，timeoutMs 最长 30 分钟。保存 job，首段已返回。running 用 hand_wait({job, waitMs:2000, ...next}) 续读，两路分别累计，more 时继续读。truncated 时另看最新 stdoutTail 和 stderrTail。exited 核对 exit 和 signal。只用 hand_cancel({job}) 取消当前镜像任务的指定命令。不同镜像共用真实根，busy 时等待，不取消其他任务。
9. 断线先 hand_jobs({}) 找回 job，再 hand_wait。每次新 exec 默认会分配新 job。相同 job 只取原结果。unknown 表示助手无法确认结果，人工核查 Hand。超时、断线或未知结果先核对实际任务和文件，不自动重放写回、刷新、建任务或命令。
