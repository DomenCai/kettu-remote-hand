# Kettu Remote Hand 0.2.0

MacBook（Hand）保留真实 Git 项目、索引和命令环境。Mac mini（Brain）用自己的 Claude / Codex 账号编辑一次性镜像。两台 Mac 使用 Kettu 原生配对、端口转发和会话派发。无需 SSH、ACP、GitLab 或修改 Kettu。原型面向两台互信的机器、一个项目和一对助手。

## 本机验证与安装包

需要 Node.js 22+ 和 Git，运行时无 npm 依赖。以下命令在源码根目录执行。

```sh
npm test
npm run bundle
```

测试在临时目录建立真实仓库，启动双端助手、CLI 和多个 stdio MCP 进程。两端直接连接对方的 127.0.0.1 随机端口。验证两个任务、未提交及未跟踪文件、补丁、索引不变、指定路径写回、批次冲突、并发竞争、链接越界、分支漂移、错误密钥和项目、命令白名单。面板用 Node VM 模拟 Kettu API 和定时器，覆盖唤醒、复用、断线、退避、时钟回拨、并发改配置及暂停重载。单测面板可运行 `node --test test/panel.test.mjs`。完整测试需要允许回环监听，不访问真实设备或 Kettu。

`dist/remote-hand/` 是可独立复制的本地插件目录。只打包清单、QuickJS、Skill、Node 源码和本文。不要安装整个开发仓库。两端各保留一份解包目录供手动启动助手，在 Kettu 的本地插件安装入口选择含 `plugin.json` 的这一层，审阅并启用脚本、MCP 和 Skill。确保 Kettu 启动的进程也能在 PATH 找到 Node。接口依据 Kettu `2804e8d`，两份 manifest schema 均为 1.1.0。

## 两端升级与自动连接

1. **两端分别更新**。打包只更新本仓库的 dist。已安装的 0.1.0 需在每台 Kettu 中从新版目录更新或重新加载，并确认版本为 0.2.0。沿用原来的 host、local、remote 三项设置和助手配置，升级前若需换目标，先关闭旧版映射。0.1.0 的关闭操作没有持久暂停记录，升级后首次唤醒默认自动连接。
2. **核准权限**。保留 `remote.hosts` 和 `remote.forward`，两台主机都要允许端口隧道及对方访问指定助手端口。新增 `sessions.summary` 用于接收 `session.started`，脚本不读取或保存会话摘要。新增 `tools` 用于暴露无参数的原生插件工具 `ensure_tunnel`，需允许相应 Agent 或 Bot 使用。
3. **两端各唤醒一次**。插件按需加载，安装、重载或 Kettu 重启后，在每台机器上任选一种方式触发：新开会话、打开「远程助手」面板、在已有会话或 Bot 调用 `kettu_remote_hand__ensure_tunnel({})`（名称以宿主工具列表为准）。若旧会话尚未看到新增工具，可新开会话。没有通用开机事件，未激活时只改设置不会唤醒。两个插件实例各自维护本机通路，不依赖相同插件 ID 或跨端唤醒。stdio MCP 和助手本身不会唤醒 QuickJS。
4. **确认状态**。原生工具只核对本机配置，无目标参数。返回的 state 为 mapped、retry、invalid 或 paused，reason 说明原因。mapped 只表示本地回环映射存在，`assistantChecked` 恒为 false。首次成功 prepare 才验证双向通路、助手及项目配对。手动点「刷新主机与隧道」可重读面板，退避期内显示最近状态。
5. **暂停与恢复**。本机面板点「关闭并暂停自动连接」会保存暂停并关闭受管映射。即使正在连接，打开完成后也会核对并回收。暂停跨脚本重载和应用重启保留，改设置、新会话、工具调用均不会恢复。仅点「连接并恢复自动」才重新开启。若面板提示保存失败，须在重载前重试。两端独立暂停，彻底停止时两端都要操作。直接断开宿主中的隧道会触发自动重建。

激活后每 15 秒核对主机在线状态及隧道列表，匹配则复用，发现监听消失时尝试重建。离线或连接失败按 2、4、8、16、32、60 秒退避，随后每 60 秒重试。计时只在脚本存活期间有效。配置变更立即重新核对，先清理上次管理的旧映射，再使用新设置。端口被其他映射占用时保留该映射并报错。重连不探测应用层，不重放文件写回或命令。

## 首次启动

1. 在 Kettu 中完成双向主机配对，确认两端互相可见且在线。每台机器准备一个 Git 工作树以外的私有目录。在两端分别执行下面两行。

   ```sh
   umask 077
   mkdir -m 700 "$HOME/.kettu-remote-hand"
   ```

2. **仅在 Hand 首次创建**项目专用的 32 字节随机密钥。通过双方认可的安全通道把原始文件复制到 Brain 同一相对位置，两端都设为 0600。不要在聊天、项目、命令参数或日志中传递内容。每个项目独立生成，切换项目不要复用状态目录。

   ```sh
   node -e 'require("node:fs").writeFileSync(process.env.HOME+"/.kettu-remote-hand/pair.key",require("node:crypto").randomBytes(32),{flag:"wx",mode:0o600})'
   ```

3. 两端各自创建 `~/.kettu-remote-hand/config.json`，权限 0600。替换为本机规范绝对路径，不使用 `~`。两端 `project` 必须相同。Hand 选择有提交、当前在分支上的真实 Git 根目录。命令可完全省略，默认全部拒绝。

   **Hand**

   ```json
   {
     "role": "hand",
     "project": "demo",
     "root": "/Users/book/Developer/demo",
     "port": 43801,
     "peerPort": 43802,
     "commands": { "pwd": ["/bin/pwd"] }
   }
   ```

   **Brain** 使用独立父目录，`main` 需要为空或尚未创建。助手创建纯本地主仓和同级 `tasks/<UUID>`，不配置 Git remote。

   ```json
   {
     "role": "brain",
     "project": "demo",
     "root": "/Users/mini/Mirrors/demo/main",
     "port": 43801,
     "peerPort": 43802
   }
   ```

4. 两端分别在保留的插件目录手动运行并保持前台。看到 `ready hand 43801` 或 `ready brain 43801` 后，在 Brain 的 Kettu 注册 `/Users/mini/Mirrors/demo/main` 为项目。该空仓只提供注册点和共享 Git 对象库。每次 prepare 才在独立的 detached linked worktree 中生成快照提交。

   ```sh
   node src/cli.mjs serve
   ```

5. 双方在右侧「远程助手」查看对端主机 ID，填入各自插件设置。每端本地隧道端口填**自己的 peerPort**，对端助手端口填**对方的 port**。示例中每台机器都把 127.0.0.1:43802 映射到另一台的 127.0.0.1:43801。已激活的插件收到配置变更后自动连接。Hand 发起 prepare 时 Brain 会反向请求快照，需要双向通路。

6. 在项目会话启用插件 MCP 和 `remote-hand` Skill，必要时新开会话。QuickJS 只调用宿主 API，无任意 spawn 能力。启动 MCP 不会拉起常驻助手，助手未启动时工具会返回本机 socket 连接错误。停止时先在两端面板关闭并暂停，再在两个助手终端按 Ctrl+C。若进程异常退出留下 control.sock，须先确认原进程已退出再移走残留 socket。

## 会话入口

1. **Hand 顶层会话主导**。以真实项目根为 cwd，调用 `hand_prepare({})`。返回 `task`、Brain 的 `path`、`main`、Hand 的分支和提交 `rev`、文件数及部分跳过计数。先用 Kettu `list_targets` 和 `list_agents` 核对可用值，再调用原生 `start_session`。例如将下列占位内容换成实际返回值。

   ```json
   {
     "host": "<Brain 主机 ID>",
     "project": "/Users/mini/Mirrors/demo/tasks/<完整 task UUID>",
     "agent": "<目标 Claude 或 Codex 的 agent ID>",
     "prompt": "只编辑当前镜像，先用 hand_status 核对，完成后用 hand_diff 报告差异，等待写回授权。"
   }
   ```

   使用已注册主仓下的 linked worktree 绝对路径。**省略 worktree 参数**，不要再次建树。跨机或工具派发已有 linked worktree 时，宿主可将其归回主项目。子会话直接在返回的任务路径工作。Hand 主会话也可传 task 核对差异和写回。

2. **Brain 的 Claude / Codex 主导**。在 Brain 的空 main 根直接调用 `hand_prepare` 或 CLI 的 `prepare`。用户用返回的 Mac mini 绝对任务路径打开「本地模式」顶层会话，避免再次创建 worktree。手动打开会注册为独立项目，侧栏会多一条临时项目，可归组。直接从空 main 新建普通工作树不会带入真实代码。具备原生工具权限的顶层会话可反向派发到另一台主机，自动派出的子会话不能再次派发。子会话执行 Hand 命令可直接用 `hand_run`，无须另派会话。

3. **Bot**。可在助手配置中设置可选 `"controller": "/绝对路径/专用控制目录"`，仅为该精确 cwd 开放 prepare。Bot 主会话需有对应 MCP 和派发权限，也可由人先 prepare。在 Brain 授权该项目专属的额外目录 `/Users/mini/Mirrors/demo/tasks` 或单个任务目录，用已有任务路径派发，避免可写项目授权触发强制再建树。不要授权跨项目上级目录。父目录授权包含同项目其他任务，需隔离时只授权单个目录。若宿主强制另建树，停止并改用手动本地模式。

## CLI 与工具

CLI 从实际 cwd 工作。设 `RH` 为插件目录内 cli.mjs 的绝对路径。用下面的命令可不经过模型完成一次闭环。

```sh
# Hand，当前目录为真实项目根
RH=/absolute/path/to/remote-hand/src/cli.mjs
node "$RH" prepare

# Brain，先进入返回的 path，再编辑已有的 README.md
RH=/absolute/path/to/remote-hand/src/cli.mjs
node "$RH" status
node "$RH" diff '{"paths":["README.md"]}'
node "$RH" apply '{"paths":["README.md"]}'
node "$RH" run '{"command":"pwd"}'

# Hand，当前目录为真实项目根
node "$RH" status '{"task":"<完整 task UUID>"}'
```

| MCP 工具 | CLI | 参数与结果 |
| --- | --- | --- |
| hand_prepare | prepare | 无参数，每次生成独立任务 |
| hand_status | status | 列出与基线不同的文件状态 |
| hand_diff | diff | 可选 paths，返回基线到镜像的全文件文本补丁，供审阅 |
| hand_apply | apply | 必填非空 paths 数组，返回实际写入的 written |
| hand_run | run | 必填 command 名称，返回 exit、signal、stdout、stderr |

后四项在 Hand 根必须带 task，在 Brain 任务根禁止带 task。MCP 由宿主用会话 cwd 启动，工具不接受 cwd、绝对项目路径、sessionId 或任意 argv。只匹配配置根或任务根，子目录不匹配。CLI 和 MCP 通过私有 Unix socket 访问助手。测试用 `REMOTE_HAND_HOME` 覆盖状态目录，正常插件使用默认目录。

## 安全边界与限制

- 仅监听 IPv4 回环。项目密钥用于 AES-256-GCM 双向认证加密，绑定项目、方向和请求，时间窗 60 秒并去重。两机需校时。双端互信，持有密钥的对端可操作整个绑定项目。任务隔离防止串改和误操作，同一系统用户下的任意进程不受此权限模型隔离。
- Hand 读取当前工作树，包括暂存之后的未提交内容和未忽略的未跟踪文件。使用仓库 Git 忽略规则，跳过 .git 前缀、.env、常见凭据及私钥、部分工具配置、依赖、构建目录、二进制、硬链接和符号链接。过滤规则见 src/files.mjs，无法识别任意源码中的秘密。不要依赖全局 Git 忽略配置。先检查项目范围，确保没有应保密的明文或命令输出。快照和基线留在本地磁盘，需自行管理保留期。
- 普通 UTF-8 文本每文件至多 128 KiB，最多 2000 个文件、合计 2 MiB。初始快照可跳过不支持的文件，skipped 不含名称过滤和 Git 忽略。镜像扫描遇到不支持的文件可能拒绝整次操作。仅支持修改文本和在已存在的父目录新增普通文件。拒绝删除、改权限、链接、嵌套仓库、越界、分支或提交漂移。不要在镜像做 Git 提交或切换 HEAD。
- 参考 paseo-remote-hand 的 server/mirror/sync 三方对账思路，独立实现文本子集。Hand 保存权威基线。仅镜像变化为 ready，两边相同为 same，可推进基线。仅 Hand 变化为 hand-only，保留本机修改。双方不同为 conflict，整批拒绝。无自动合并或持续拉取，发生冲突时保留原任务，在新任务人工重新合并。Hand 不执行 add、commit 或 checkout。
- 每个项目只运行一个 Hand 助手。单进程同步串行预检和写回，同目录临时文件替换，新增使用排他创建。外部编辑器或 Git 操作不参加助手锁，避免写回时并行编辑、换目录和切分支。多文件写入没有崩溃回滚，磁盘失败或断线后先核对 Hand 实际内容。替换文件不保证保留 ACL、扩展属性等元数据。
- 预设命令使用 Hand 配置的绝对可执行文件及固定参数，固定 cwd，精简环境，无 shell 拼接，15 秒超时，输出上限 64 KiB。测试脚本可能执行镜像写回的代码，授权前需审阅。仅配置可信命令，避免解释器、交互程序和会启动后台服务的脚本。助手不会自动重试。
- 原型无自动清理、断点续传或守护进程。任务完成后先核对写回、保留所需差异，再按 Git 常规方式从主仓移除对应 worktree。两端状态目录中的任务 JSON 以及 Brain Git 对象可能仍保留代码。
