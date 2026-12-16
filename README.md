# Kettu Remote Hand 0.4.0

源电脑（Hand）保留真实 Git 项目、索引和运行环境。镜像电脑（Brain）用自己的账号编辑副本。两端都能在 Kettu 搜索「远程助手」。

## 第一次使用

1. 两台 Mac 在 Kettu 配对，允许双向端口转发。两端都需要 Node.js 22+ 和 Git。把完整的 `remote-hand/` 解压到固定位置，在 Kettu 本地插件安装入口选含 `plugin.json` 的目录，启用脚本、MCP 和 Skill。
2. 两边各双击包顶层 **RemoteHand.command**。真实项目所在电脑选 1，另一台选 2。源电脑可直接粘贴有提交的 Git 根目录。仅完全信任对方时确认命令授权。两边各自复制本机面板密钥，粘贴到本机插件的 **apiToken** 安全输入框一次，随后清空剪贴板。端口和旧版 host 通常都留默认。
3. 两边各打开「远程助手」，从已配对电脑中选对方一次。面板会记住选择。源电脑点「生成项目邀请」，十分钟内可直接使用刚确认的目录和权限。也可手填真实路径，仅同步文件。文件同步允许对方读取和写回项目。
4. 在可信环境中复制邀请，五分钟内到镜像电脑点「用邀请码接入」。输入可见，只粘贴到该表单，用完清空剪贴板。不要经聊天、命令行、日志或设置传递。镜像目录留空会用 `~/Mirrors/<项目名>/main`。接入后点「准备常驻镜像」。无需交换项目密钥或再次绑定面板。

**已经配过的项目**可跳过邀请。源电脑双击入口，选 `s`、已有项目编号并确认，即可一次开通可信执行。再次选择已开启的项目，输入 `y` 可关闭，回车保持原状。持该项目密钥的设备可持续以源电脑用户身份执行任意 shell，无逐条审批，权限可涉及项目以外的文件。仅绑定项目不会自动开通命令。

## 日常使用

搜索「远程助手」。首页显示电脑角色、本机助手和项目认证状态。只有一个常用项目时，认证成功后可直接刷新常驻镜像。多项目可从项目列表打开常驻路径。复用已有任务不会主动拉取更新。独立任务用于另起工作树。

在任务详情分别复制路径和派发说明。在镜像电脑核实路径，以「本地模式」打开原目录，或由有权限的顶层会话派发。插件不自动开会话或跳转。写回前检查差异，逐文件预览确认。测试、构建、Git 用 `hand_exec` 在源电脑执行，不可用时报告并停止，不在镜像机回退执行。命令记录可看状态、首尾输出和确认取消。

## 同版升级与换机

1. **优先在原来源升级。** 两端先确认没有进行中的写回或命令。Kettu 按本地来源路径识别插件。将完整新版包放回原安装来源目录，保留自有资料，在原插件上点「重新载入」，即可保留插件身份。Mac mini 若曾从临时目录安装，先确认原路径仍由自己控制，再恢复该路径下的完整包。不要手改 Kettu 内部缓存。
2. **只有原来源无法继续使用时才换目录。** 新路径会产生新插件身份。停用旧插件仍会占用同名 Skill，MCP 也可能被改名。**如果安装预览提示跳过同名 `remote-hand` Skill，先停止安装，核对冲突来源。**
   - 记下原来源、对端电脑、端口、项目筛选、暂停状态和授权范围。保留助手私有目录（默认 `~/.kettu-remote-hand`，自定义时以 `REMOTE_HAND_HOME` 为准）、项目配对、镜像和任务数据。无需重新配对。
   - 请本人在 Kettu 核对旧插件及其来源，确认可以接受丢失该插件的私有设置和存储后，再移除旧插件。不要移除其他来源的同名项。
   - 从固定目录重新预览并安装完整包。若新来源已安装，移除旧插件后在新插件上点「重新载入」。重新授权并核实 `remote-hand` Skill 未被跳过、MCP 实际名称和工具可用、脚本已启用且能搜索「远程助手」。按原设置恢复端口、筛选和本机 `apiToken`。原先暂停时，先在新面板暂停再选对端电脑。
3. **更新插件后再升级助手。** 版本仍为 0.4.0，请检查新项目入口和实际能力。从更新后的目录双击 `RemoteHand.command`，已有设置按回车，按提示确认升级。若仍提示能力缺失，核实来源和运行进程，无任务后可在包目录执行 `node src/cli.mjs setup hand --restart`，镜像端换成 `brain`。原助手的项目、索引、历史、密钥和端口可继续使用。显式关闭的面板需手动恢复。
4. 默认本机地址为 `http://127.0.0.1:43803`。旧设置若显式留空，Kettu 不授予该地址的网络访问，请填回默认地址或入口显示的自定义地址。令牌错误时双击入口选 `s` 复制本机密钥。助手不可用时先双击启动。仅映射时在两端核对选中电脑、暂停、转发端口和时钟，再检查双向认证。
5. 断线后让隧道自动重连。接入结果不明先刷新两端。源端已提交时，在镜像端「恢复已提交绑定」只验证并补齐本机绑定。源端未提交则在源端取消未用邀请后重新生成。取消邀请不会撤销已完成的绑定。不要重复提交结果未知的请求。

## 本机验证与安装包

需要 Node.js 22+ 和 Git，运行时无 npm 依赖。以下命令在源码根目录执行。

```sh
npm test
npm run bundle
```

测试在临时目录建立真实仓库，启动双端助手、CLI 和多个 stdio MCP 进程。两端直接连接对方的 127.0.0.1 随机端口。验证 HTTP 单文件预览和写回、多项目授权、旧任务续用、常驻刷新、4,041 文件的大仓增量、重启、并发启动、未提交及未跟踪文件、补丁、索引不变、指定路径写回、批次冲突、并发竞争、链接越界、分支漂移、错误密钥和项目、预设白名单、信任开关、工作区一致性、命令去重、异步取消和多字节日志截断。面板通过 Node VM 模拟 Kettu API 和定时器，并经真实回环 HTTP 驱动双端助手。测试覆盖唤醒、复用、断线、退避、时钟回拨、并发改配置及暂停重新载入。面板回归可运行 `node --test test/panel.test.mjs`。测试需要允许回环监听，不访问真实设备或已安装的 Kettu，也不依赖 Kettu 源码。

`dist/remote-hand/` 是可独立复制的本地插件目录。只打包清单、QuickJS、Skill、Mac 入口、Node 源码和本文。不要安装整个开发仓库。两端各保留一份解包目录供手动启动助手，在 Kettu 的本地插件安装入口选择含 `plugin.json` 的这一层，审阅并启用脚本、MCP 和 Skill。确保 Kettu 启动的进程也能在 PATH 找到 Node。接口依据 Kettu v0.1.77（`e403713`），两份 manifest schema 均为 1.1.0。

## 两端升级与自动连接

1. **兼容旧安装**。两端隧道协议需同版。0.2 的单项目配置、pair.key、任务 JSON 和 worktree 可原地沿用，无需重新 init 或 bind。首次变更配置时保留旧项目及其密钥路径。旧 Hand 的控制目录可以是本项目根的严格祖先，仍在该控制目录本身仅允许执行 prepare。新绑定和跨项目路径继续禁止重叠。保留原有 host、local、remote 设置，也可在面板选择已配对电脑。
2. **核准权限**。保留 `remote.hosts` 和 `remote.forward`，两台主机都要允许端口隧道及对方访问指定助手端口。`sessions.summary` 用于接收 `session.started`、`session.toolFinished`、`session.turnEnded`，脚本不读取或保存会话摘要。`tools` 用于暴露无参数的原生插件工具 `ensure_tunnel`，需允许相应 Agent 或 Bot 使用。`network.custom` 仅用于面板访问本机助手的默认或自定义 URL。
3. **两端各唤醒一次**。插件按需加载，安装、重新载入或 Kettu 重启后，在每台机器上任选一种方式触发：新开会话、既有会话完成工具调用或一轮响应、搜索打开「远程助手」面板、在已有会话或 Bot 调用 `kettu_remote_hand__ensure_tunnel({})`（名称以宿主工具列表为准）。若旧会话尚未看到新增工具，可新开会话。没有通用开机事件，未激活时只改设置不会唤醒。两个插件实例各自维护本机通路，不依赖相同插件 ID 或跨端唤醒。stdio MCP 和助手本身不会唤醒 QuickJS。
4. **确认状态**。原生工具只核对本机配置，无目标参数。返回的 state 为 mapped、retry、invalid 或 paused，reason 说明原因。mapped 只表示本地回环映射存在，`assistantChecked` 恒为 false。打开首页会读取本机助手。只有一个常用项目且有映射时会检查双向认证，十五秒内复用最近结果。也可在项目详情单独检查。点「重新检查连接与助手」可刷新认证，隧道退避期内保持最近状态。后台会话事件与定时重连不调用助手。
5. **暂停与恢复**。本机面板点「手动暂停本机映射」会保存暂停并关闭受管映射。暂停只影响本机映射，仍在运行的命令和对端权限不变，对端仍可通过其映射访问本机助手。即使正在连接，打开完成后也会核对并回收。暂停跨脚本重新载入和应用重启保留，改设置、新会话、工具调用均不会恢复。仅点「连接并恢复自动」才重新开启。若面板提示保存失败，须在重新载入前点「重新保存暂停状态」。两端独立暂停。需要关闭可信执行时请在源电脑操作。直接断开宿主中的隧道会触发自动重建。

激活后每 15 秒核对主机在线状态及隧道列表，匹配则复用，发现监听消失时尝试重建。离线或连接失败按 2、4、8、16、32、60 秒退避，随后每 60 秒重试。计时只在脚本存活期间有效。配置变更立即重新核对，先清理上次管理的旧映射，再使用新设置。端口被其他映射占用时保留该映射并报错。重连不探测应用层，不重放文件写回或命令。

## 高级用法 · 手动初始化和绑定

使用真实绝对路径，项目须在普通 Git 分支上且至少有一次提交。默认状态目录为 `~/.kettu-remote-hand`，可用 `REMOTE_HAND_HOME` 指向另一个私有目录。不要放在工作树内。状态目录权限 0700，密钥文件 0600。本节的离线配置命令需先停止本机助手。以下命令在各自插件目录执行。

1. Hand 首次初始化并绑定，按需授权固定命令。

   ```sh
   node src/cli.mjs init hand
   node src/cli.mjs bind demo /Users/book/Developer/demo
   node src/cli.mjs allow demo pwd /bin/pwd
   ```

2. Brain 执行 `node src/cli.mjs init brain`。通过双方认可的安全渠道，将 Hand 生成的 32 字节 `pair-demo.key` 原样放入 Brain 私有状态目录，再执行以下命令。不要在聊天、项目、命令行参数或日志中传递密钥内容。

   ```sh
   node src/cli.mjs bind demo /Users/mini/Mirrors/demo/main
   ```

   每个项目有独立父目录，包含固定的 `main` 和同级 `tasks/<UUID>`。main 使用空目录或此前创建的专用镜像仓。增加项目只重复两端的 bind、密钥传递和可选命令授权。项目名由 1 至 64 个英文字母、数字、下划线或短横线组成。拒绝重复项目、重叠根、路径别名及复用密钥。bind 可追加一个专用控制目录，仅允许从该目录准备对应项目。

3. 可选设置。手动 init 后面板和按需启动默认关闭。首次 setup 会开启两者。执行 `node src/cli.mjs panel 43803` 生成独立的 `api.token`，把返回的回环地址填入本机插件的 `apiUrl`，通过本机安全输入将文件内容填入 secret 设置 `apiToken`。命令仅输出地址和文件路径。勿使用项目密钥。用 `panel off` 停用。执行 `node src/cli.mjs auto on` 允许来自已授权目录的 CLI 或 MCP 首次操作启动本机助手，`auto off` 关闭。启动 MCP、打开 HTTP 面板均不会直接启动另一台助手。

4. 手动排查时可在两端前台启动 `node src/cli.mjs serve`，等待 `ready hand 43801` 或 `ready brain 43801`。此时 Brain 可将 main 注册为稳定项目根，等待首次 persistent 准备成功再编辑。若使用自定义端口，初始化命令为 `init hand|brain <port> <peerPort>`。两端在 Kettu 中配对，在面板选择已配对的对方电脑或沿用原 host，各自把本机 peerPort（默认 43802）转发至对方 port（默认 43801）。Hand 发起操作时 Brain 会反向访问 Hand，两个方向都要连通。

5. 停止时先在两端面板暂停映射。前台助手按 Ctrl+C，自动启动的助手需先核实私有目录 `serving` 记录的 PID 与本机助手一致，再发 SIGTERM。助手不会修改 Kettu 的暂停状态。若异常退出后残留 `starting`、`serving` 或 `control.sock`，确认原进程已退出再人工处理。启动和升级不会自动移走旧 socket。setup 仅在确认升级或显式指定 --restart 后停止核实过的助手。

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

2. **Brain 的 Claude / Codex 主导**。在 Brain 的 main 根直接调用 `hand_prepare` 或 CLI 的 `prepare`。用户用返回的 Brain 绝对任务路径打开「本地模式」顶层会话，避免再次创建 worktree。手动打开会注册为独立项目，侧栏会多一条临时项目，可归组。常驻模式使用返回的 main 本身，独立模式仅使用返回的任务目录。需要反向委派时，获授权的 Brain 顶层会话也可用 `list_targets` 和 `list_agents` 核实 Hand 主机、项目与代理，再调用 `start_session`。明确源项目的操作权限，勿将镜像路径当成 Hand 路径。两个方向派出的子会话都不能再次派发。子会话执行 Hand 命令可直接用 `hand_exec` 或预设 `hand_run`，无须另派会话。

3. **Bot**。可在 bind 末尾追加专用控制目录，仅为该精确 cwd 开放 prepare。Bot 主会话需有对应 MCP 和派发权限，也可由人先 prepare。在 Brain 授权该项目专属的额外目录 `/Users/mini/Mirrors/demo/tasks` 或单个任务目录，用已有任务路径派发，避免可写项目授权触发强制再建树。不要授权跨项目上级目录。父目录授权包含同项目其他任务，需隔离时只授权单个目录。若宿主强制另建树，停止并改用手动本地模式。

## CLI 与工具

CLI 从实际 cwd 工作。设 `RH` 为插件目录内 cli.mjs 的绝对路径。用下面的命令可不经过模型完成一次闭环。

```sh
# Hand，当前目录为真实项目根
RH=/absolute/path/to/remote-hand/src/cli.mjs
node "$RH" prepare '{"mode":"persistent"}'

# Brain，先进入返回的 path，再编辑已有的 README.md
RH=/absolute/path/to/remote-hand/src/cli.mjs
node "$RH" refresh
node "$RH" status
node "$RH" diff '{"paths":["README.md"]}'
node "$RH" apply '{"paths":["README.md"],"review":"<本次 diff 返回值>"}'
node "$RH" run '{"command":"pwd"}'

# Hand，当前目录为真实项目根
node "$RH" status '{"task":"<完整 task UUID>"}'
```

| MCP 工具 | CLI | 参数与结果 |
| --- | --- | --- |
| hand_prepare | prepare | mode 默认 isolated，每次从 Hand 当前快照建立新任务。persistent 首次填充 main，后续复用同一任务 |
| hand_status | status | 核对基线及双方路径并集，返回 changes |
| hand_refresh | refresh | 仅常驻，安全拉取 Hand 改动和新增目录，返回 written 和剩余差异 |
| hand_diff | diff | 可选 paths，返回基线到镜像的全文件文本补丁及 review |
| hand_apply | apply | 必填非空相对 paths，建议带同组路径的 review，返回 written |
| hand_run | run | 必填预设 command 名称，返回 exit、signal、stdout、stderr |
| hand_exec | exec | 必填 shell 字符串 command，可选 cwd、timeoutMs、waitMs、job |
| hand_wait | wait | 必填 job，可选 waitMs、stdoutOffset、stderrOffset |
| hand_cancel | cancel | 必填 job，终止本任务的指定命令，已结束则返回结果 |
| hand_jobs | jobs | 列出本任务近期的 job、started（毫秒时间戳）及 status |

除 prepare 外，Hand 从真实根调用时必须传 task，Brain 从常驻根或独立任务根调用时禁止传 task。助手只匹配真实 cwd，拒绝子目录、任意项目参数、绝对文件路径或额外 argv。stdio MCP 和 CLI 使用私有 Unix socket。首次准备和刷新返回的 transferred、bytes、batches 统计拉取的正文，未计清单、协议开销和去重命中。

### 在可信 Hand 运行命令

两端同步更新助手并启用双向隧道。默认仅允许预设。已有绑定也可在 Hand 包目录执行 `node src/cli.mjs setup hand --trust demo` 热授权。新项目可用 `node src/cli.mjs setup hand --approve-root /absolute/git/root` 临时批准该根的可信命令，再到面板确认邀请。仅已绑定项目可设为 `trustedExec: true`。关闭用 `node src/cli.mjs setup hand --untrust demo`。Brain、面板令牌都不能开启权限。开启后，持有该项目密钥的设备可按 Hand 用户权限运行任意 shell，无逐条审批。仅向完全信任的设备和代码开放。

- 在源电脑双击 `RemoteHand.command`，选 `s` 和项目编号。根据当前状态提示开启或关闭可信执行，只有输入 `y` 才变更。若提示助手缺少能力，先在 Kettu 从原来源「重新载入」插件，再按向导升级助手。
- 在线变更走源电脑私有控制套接字，保存后立即生效。该项目有命令运行时关闭会被拒绝，权限保持原状。请等待完成，或在对应任务的「命令记录与取消」确认取消后再关闭。其他项目不受影响。
- 关闭会拒绝新的任意命令，保留文件同步、预设、任务和历史。命令记录仍受可信执行权限保护，重新开启后可查询保留期内的结果。镜像端点「重新检查连接与助手」更新权限状态。
- 助手已停止时，单独使用 `setup hand --untrust demo` 会离线关闭，保持助手停止。旧命令 `node src/cli.mjs trust demo on` 和 `node src/cli.mjs trust demo off` 仍需先停止助手。

```sh
# Brain 镜像根，Hand 真实根调用时在每个 JSON 中另传 task
node "$RH" exec '{"command":"pnpm test","waitMs":500,"timeoutMs":600000}'
node "$RH" jobs
node "$RH" wait '{"job":"<命令 ID>","waitMs":2000,"stdoutOffset":0,"stderrOffset":0}'
node "$RH" cancel '{"job":"<命令 ID>"}'
```

1. 两种命令都先检查镜像 HEAD、Hand 分支和同步范围内的完整路径、内容与可执行位。发现差异先用 status、diff 核对。按授权 apply，常驻任务可明确 refresh，冲突须人工合并。不会自动改文件或基线。忽略项、依赖和未纳入快照的文件不参与一致性保证。执行期间同一 Hand 根拒绝其他命令和 apply，整台助手最多同时执行 4 个命令。避免并行外部修改。
2. exec 使用 Hand 用户登录 shell 的非交互 `-lc`，默认在真实根启动。cwd 仅可指定已存在的根内相对目录，禁止链接跳转。沿用 Hand 的 PATH 并补入 mise、pnpm、Homebrew 常见路径。仅取本机基础环境变量，不接受远端环境或转发 Agent 凭据。登录脚本仍会生效。工作目录不构成沙箱，命令可自行访问其他目录、改变仓库或打印敏感信息。
3. command 最多 32 KiB。超时默认 5 分钟，timeoutMs 为 1 至 1800000。waitMs 为 0 至 5000，exec 默认等 500 ms，wait 默认立即返回。status 为 running 时继续 wait，exited 核对 exit 和 signal，另有 timeout、cancelled、failed、unknown。超时、取消、助手正常关闭和主进程退出均清理命令进程组。请勿启动后台服务，主动脱离进程组的进程须自行核查。
4. stdout 和 stderr 分别分页，每页最多 16384 个 UTF-16 码元。首次 exec 已含首段，续读把 next 的两个字段原样展开传给 wait。more 表示当前还有未读前段，即使已退出也要读完。每路保留前 2 MiB，超限继续消费，truncated 为 true，stdoutTail、stderrTail 提供各自日志末尾至多 4096 个码元的快照，超过一页时也可返回该快照，不要逐页拼接尾部。输出按 UTF-8 解码。
5. task 是镜像标识，job 是一次命令标识。默认每次新调用生成新 job。需要去重时预先提供当前 13 位毫秒时间戳、短横线及小写 UUID 拼成的 job，首次提交时钟误差不超过 60 秒。相同 job 仅取原结果，变更命令、目录、超时或任务会被拒绝。断线查 jobs 和 wait，禁止盲目重发 exec。Hand 私有目录保留最近约 24 小时的结果，最多 256 条，总量超过 128 MiB 时新任务会清理旧记录。助手异常退出留下的运行记录标为 unknown，不接管 PID、不重跑，须到 Hand 核实副作用及残留进程。

## 用面板完成一次写回

1. **选项目**。首页分别显示对端电脑、隧道和本机助手。打开项目时重新读取本机助手的授权清单。已绑定项目优先显示，点「管理授权项目」可查看其他项目。解绑只清除面板偏好，不撤销助手授权，也不删除任务。
2. **选任务**。默认模式决定主按钮。两个模式可同时用，直接点另一个按钮即可。复用常驻只核对任务，不拉取更新。独立任务每次从 Hand 当前快照新建，不带入常驻未写回的改动。任务列表常驻置顶，带创建时间的新任务优先。委派前在详情核对完整任务 ID、项目和目标电脑。
3. **核对路径**。Hand 可重新查看新任务准备成功时记录的远端路径。它只供核对，可能已经失效，不能当成本机路径或直接执行。旧任务没有路径时，到 Brain 查看。Brain 的主仓和独立 worktree 都用原路径打开，无需再建树。
4. **检查和写回**。差异是上次检查的快照，冲突优先，每页 100 项。只有「可写回」且完整显示补丁才可确认。写回、刷新或预览过期后，点「重新检查差异」。暂停或改设置后从首页重新读取。超时或中途断线时请先核实双方文件和任务，确认结果后再清除提示。自动重连不会重放操作。

| 面板状态 | 处理方式 |
| --- | --- |
| 双方冲突 | 两边都有不同修改，保留双方文件，人工合并后重查 |
| 可写回 | 仅镜像修改，核对完整补丁并确认单个路径 |
| 仅源项目变更 | 常驻可安全刷新，独立任务可重新准备 |
| 两端一致 | 无需重复写回，常驻可刷新推进基线 |
| 已忽略、删除或改名、权限变更 | 不可写回，先核对忽略规则、文件及权限 |

## 本机面板接口

setup 或 panel 启用后仅监听 IPv4 回环。面板先核对端口、现有映射和无凭据探测的固定拒绝响应，再向配置的本机地址发送令牌。此检查用于识别误填服务，不能防御本机恶意仿冒。向 `apiUrl` 的 `/v1` 发送 POST，使用 `Authorization: Bearer <apiToken>` 与 `Content-Type: application/json`。响应为 `{value}` 或 `{error}`。面板令牌可访问本助手所有已绑定项目，应当像项目凭据一样保护。

- `{op:"list"}` 返回 role、version、capabilities、projects，各项目含 project、root、可选 paired、trustedExec 和已就绪 tasks。Brain 任务含 path，Hand 的 path 为可选展示值。
- 用 capabilities 判断能力。Hand 的 list 还可返回 approvedRoot、approvedExec、approvalExpiresAt 和 pendingInvites，Brain 返回 pendingJoins。旧助手缺少能力时保留原项目操作，先重新载入正确来源并升级助手。
- Hand 的 invite 传 root，可选 project、trustedExec。开启命令须先在源电脑本机批准同一路径。返回 project、invite、expiresAt。cancelInvite 传 project。Brain 的 join 仅通过回环 POST 正文传 invite 和可选 root。一次性邀请只在内存中展示。双方用临时密钥交换派生项目密钥，反向确认后持久化绑定。中断恢复记录仅含项目、目录、时间和派生密钥。recover 传 project、待恢复 id 和可选空白镜像目录 root，不重发 join。
- probe 传 project，返回 ok、roundTrip、peerCapabilities 和 trustedExec。只有项目密钥认证及反向随机挑战通过才判定连通。
- jobs 传 project、task，返回本任务近期 job、started、status、exit、signal。wait 和 cancel 另传 job。wait 返回首段、尾部快照和分页信息。更多内容用 CLI/MCP 的 wait 续读。cancel 仅允许该项目该任务的命令，面板要求确认，不能撤销已有文件变更。
- prepare 传 project、mode，返回 task、mode、path、rev。status、refresh 传 project、task。refresh 只适用于 persistent。
- diff 另传单项 paths，apply 再传同一项和本次 review。助手绑定项目、任务、路径、版本和两端文件状态，复核后仅写 ready。面板 review 五分钟有效，限一次，重启失效。面板禁止 exec、run、cwd 和任意命令输入。
- 请求最多 16 KiB，结果最多 256 KiB。助手处理超时 90 秒，面板每次网络等待最多 20 秒。项目和任务列表各最多 200 行，差异分页仍受整次响应大小限制。补丁含 Markdown 围栏最多 20,000 字符，写回确认文案最多 300 字符。超限时停止并提示使用 CLI，禁止依据截断内容写回。超时或断线时操作可能已经执行，先查状态，禁止自动重放。

## 命令回环协议

CLI 和 MCP 从实际工作目录连接本机私有 control.sock。先用版本、配置指纹和 hello 核对实例，再提交一次操作。Brain 从镜像路径匹配任务，Hand 从真实根和 task 匹配。跨机请求通过按项目认证的加密回环隧道交给 Hand。exec 携带任务、命令、job、镜像清单及可选工作目录、超时和等待时间。Hand 核实授权和工作区一致后持久化占位并执行。jobs、wait、cancel 不执行新命令，不要求工作区仍一致，均校验项目、真实根和任务归属。对已启动的命令，面板支持查看记录、读取结果和确认取消。发起命令需使用 CLI 或 MCP。请求超时或实例更换后先查记录，不能自动重放。

## 安全边界与恢复

- 仅监听 IPv4 回环。每个项目独立密钥，AES-256-GCM 绑定版本、项目、方向和请求，时间窗 60 秒并去重。两机需要校时。对端持有项目密钥即可操作该项目。同一系统用户下的进程不受此模型隔离。
- Hand 读取当前工作树，包含暂存后的编辑和未忽略的未跟踪文件。按仓库 Git 忽略规则及 src/files.mjs 过滤 .git 前缀、.env、常见凭据、私钥、部分工具配置、依赖、构建目录、二进制和链接。初始 skipped 不包括名称及忽略规则过滤。不要依赖全局 Git 忽略。过滤无法识别任意源码或命令输出中的秘密。
- 支持普通 UTF-8 文本，单文件最多 4 MiB，清单最多 12,000 项、128 MiB。两端仍扫描文件并交换哈希清单。Brain 按项目缓存 SHA-256 正文，首次及后续拉取每批最多 256 项、4 MiB。status 不传文件正文，diff 用本地缓存生成所选补丁（旧任务可按需读取旧基线），apply 只回传选中且需写入的正文，每次最多 4 MiB。diff 原文合计上限 8 MiB，单条协议消息上限 32 MiB，CLI 和隧道单次请求超时 120 秒。
- 常驻首建要求 main 工作树、索引和 HEAD 树为空。旧主仓已有内容会拒绝填充，可继续用独立任务。初次传输完成并复核后才落盘，未就绪任务不列出。常驻首建中断后人工再次 prepare 仅补齐缺失内容，检测到已有文件不同会停止。独立任务始终新建，不清理旧任务。不要在镜像提交或切换 HEAD。
- Hand 持有任务基线。同分支普通提交后重新核对实际文件。镜像独有修改为 ready，源项目独有修改为 hand-only，双方相同为 same，双方不同为 conflict。refresh 保留 ready 和 conflict，仅拉取安全的源项目变化并核实 same。不会自动合并、删除、改名或修改权限。遇到删除、切分支或无法可靠读取时停止，保留双方文件，先人工核查。
- 每个真实根只运行一个 Hand 助手。两模式在同一助手内串行复核、写回和推进基线。同步逻辑不在 Hand 执行 add、commit、checkout。每文件同目录临时替换或排他新增，多文件无崩溃回滚。断线后先查 status，已相同的路径可手动 refresh 或通过 CLI/MCP 对明确核实的路径 apply（不带 review）推进基线，剩余 ready 重新预览后再授权。外部编辑器和 Git 不参与锁，避免写回时并行编辑、替换目录或切分支。替换不保证保留 ACL 和扩展属性。
- hand_run 使用 Hand 固定可执行文件、参数、cwd 和精简环境，15 秒超时，每路保留前 64 KiB 和超限尾部。仅授权可信命令，避免解释器、交互程序和后台服务。测试脚本可能执行写回代码。超时后人工核查，助手不自动重试。
- 无自动清理。保留所需差异后才可人工移除独立 worktree。两端状态记录、Brain 缓存和 Git 对象仍可能包含历史代码，请保护并自行管理保留期。
