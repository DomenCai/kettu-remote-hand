---
name: remote-hand
description: 用 Remote Hand 在 Brain 准备独立任务镜像，按基线核对差异，按授权写回 Hand 或运行预设命令。
---

1. 确认两端助手和 Kettu 隧道已经就绪。不要索取密钥、传 cwd 或尝试 SSH。
2. 从 Hand 项目根、Brain 镜像主仓根或已授权控制目录调用 hand_prepare，一次调用对应一个新任务。记录 task、path、main、rev，核对项目。main 是空主仓，不能在那里开发。
3. 有原生派发权限的顶层会话可用 list_targets、list_agents 核对目标后调用 start_session，host 选 Brain，project 用返回的 path，agent 用目标可用值，prompt 说明范围。不要传 worktree。Bot 必须事先获准访问该项目的任务目录。已派出的子会话不能再派发。
4. Brain 只在任务 path 编辑。手动启动时从该路径打开本地模式顶层会话。子会话可直接使用 hand_status、hand_diff、hand_apply、hand_run，不传 task。Hand 从真实根调用这四个工具时传 task。切勿替换任务目录或提交、切分支。
5. 先 hand_status，再 hand_diff（可传 paths）。基于用户明确授权用 hand_apply 传非空相对路径数组 paths，写回后检查状态。冲突、分支变化或不支持的类型立即停下，保留双方文件，说明差异并请求人工处理。禁止用命令绕过检查。
6. hand_run 仅传已授权的命令名 command，在 Hand 执行。报告退出状态。超时、断线或结果未知时不要自动重试有副作用的操作。
