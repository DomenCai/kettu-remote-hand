---
name: remote-hand
description: 用 Remote Hand 在 Brain 准备常驻或独立镜像，核对差异、刷新、按授权写回 Hand 或运行预设命令。
---

1. 核对双方已配对和授权项目。安装、重载或重启后，两端各自新开会话、打开面板或调用本机原生工具 kettu_remote_hand__ensure_tunnel({})。mapped 只表示映射存在。paused 时停止，仅用户可手动恢复。retry 时遵循退避，不循环调用。不要索取密钥、传 cwd 或尝试 SSH。面板通过 network.custom 访问用户显式配置的本机助手，面板绑定只决定展示和准备模式。
2. 助手可手动 serve，配置 auto on 后首次授权操作也可唤起本机助手。不会唤起对端。遇到旧版本、配置不匹配、残留锁或 socket，停止并提示人工核实，不接管其他进程。
3. 从 Hand 真实根、Brain 主仓根或授权控制目录调用 hand_prepare。mode 默认 isolated，每次基于当前 Hand 新建任务。需要固定项目根时用 persistent，复用同一任务。核对 project、task、mode、path、rev，成功返回后才可编辑。已有任务无需重复准备。旧 Hand 的控制目录可为所属项目根的严格祖先，仍仅在精确目录允许 prepare。
4. 如获准派发，顶层会话先用 list_targets、list_agents 核对目标，再用 start_session，host 选 Brain，project 用返回的 path，省略 worktree。也可手动从 path 打开本地模式会话。只在返回的 path 编辑，不提交或切换分支。子会话不得再次派发。
5. Hand 从真实项目根调用其余工具时传 task，Brain 在对应 path 调用时省略 task。先 hand_status。常驻任务需要拉取本机变化时显式调用 hand_refresh，检查 written 和剩余 changes。镜像独有编辑会保留，冲突交由人工处理。
6. 写回前用 hand_diff 传明确的相对 paths 审阅。仅按用户授权对 ready 项调用 hand_apply，带同一组 paths 和 review，之后复查 hand_status。删除、改名、分支漂移、不可靠读取或预览过期时停止，核对双方文件。面板只允许单文件确认，若结果超过 256 KiB、预览超过 20,000 字符或确认信息无法完整显示，改用 CLI 分路径完整审阅，不得从截断内容推断写回。禁止用命令绕过检查。
7. hand_run 只传 Hand 已授权的 command 名称，报告退出状态。写回、刷新、建任务或执行命令时若超时或断线，先核实实际结果，不自动重放。
