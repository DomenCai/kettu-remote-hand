# Kettu Remote Hand 0.4.0

MacBook（Hand）保留真实 Git 项目、索引和命令环境。Mac mini（Brain）用自己的 Claude / Codex 账号编辑常驻镜像或独立任务。两台 Mac 使用 Kettu 原生配对、端口转发和会话派发。无需 SSH、ACP、GitLab 或修改 Kettu。两台互信的机器各运行一个助手，一对双向隧道共用多个显式绑定的项目。

## 本机验证与安装包

需要 Node.js 22+ 和 Git，运行时无 npm 依赖。以下命令在源码根目录执行。

```sh
npm test
npm run bundle
```

测试在临时目录建立真实仓库，启动双端助手、CLI 和多个 stdio MCP 进程。两端直接连接对方的 127.0.0.1 随机端口。验证 HTTP 单文件预览和写回、多项目授权、旧任务续用、常驻刷新、4,041 文件的大仓增量、重启、并发启动、未提交及未跟踪文件、补丁、索引不变、指定路径写回、批次冲突、并发竞争、链接越界、分支漂移、错误密钥和项目、命令白名单。面板通过 Node VM 模拟 Kettu API 和定时器，并经真实回环 HTTP 驱动双端助手。测试覆盖唤醒、复用、断线、退避、时钟回拨、并发改配置及暂停重载。面板回归可运行 `node --test test/panel.test.mjs`。测试需要允许回环监听，不访问真实设备或已安装的 Kettu，也不依赖 Kettu 源码。

`dist/remote-hand/` 是可独立复制的本地插件目录。只打包清单、QuickJS、Skill、Node 源码和本文。不要安装整个开发仓库。两端各保留一份解包目录供手动启动助手，在 Kettu 的本地插件安装入口选择含 `plugin.json` 的这一层，审阅并启用脚本、MCP 和 Skill。确保 Kettu 启动的进程也能在 PATH 找到 Node。接口依据 Kettu `2804e8d`，两份 manifest schema 均为 1.1.0。

## 两端升级与自动连接

1. **两端分别更新**。停用旧助手后，在两台 Kettu 中分别更新插件和助手到 0.4.0。两端隧道协议需同版。0.2 的单项目配置、pair.key、任务 JSON 和 worktree 可原地沿用，无需重新 init 或 bind。首次变更配置时保留旧项目及其密钥路径。旧 Hand 的控制目录可以是本项目根的严格祖先，仍仅允许在控制目录本身执行 prepare。新绑定和跨项目路径继续禁止重叠。保留原有 host、local、remote 设置，也可在面板选择已配对电脑。
2. **核准权限**。保留 `remote.hosts` 和 `remote.forward`，两台主机都要允许端口隧道及对方访问指定助手端口。`sessions.summary` 用于接收 `session.started`，脚本不读取或保存会话摘要。`tools` 用于暴露无参数的原生插件工具 `ensure_tunnel`，需允许相应 Agent 或 Bot 使用。`network.custom` 仅用于面板访问显式设置的本机助手 URL。
3. **两端各唤醒一次**。插件按需加载，安装、重载或 Kettu 重启后，在每台机器上任选一种方式触发：新开会话、打开「远程助手」面板、在已有会话或 Bot 调用 `kettu_remote_hand__ensure_tunnel({})`（名称以宿主工具列表为准）。若旧会话尚未看到新增工具，可新开会话。没有通用开机事件，未激活时只改设置不会唤醒。两个插件实例各自维护本机通路，不依赖相同插件 ID 或跨端唤醒。stdio MCP 和助手本身不会唤醒 QuickJS。
4. **确认状态**。原生工具只核对本机配置，无目标参数。返回的 state 为 mapped、retry、invalid 或 paused，reason 说明原因。mapped 只表示本地回环映射存在，`assistantChecked` 恒为 false。首次成功 prepare 才验证双向通路、助手及项目配对。手动点「刷新主机与隧道」可重读面板，退避期内显示最近状态。只有主动点击面板的助手操作才会发送 HTTP 请求。
5. **暂停与恢复**。本机面板点「关闭并暂停自动连接」会保存暂停并关闭受管映射。即使正在连接，打开完成后也会核对并回收。暂停跨脚本重载和应用重启保留，改设置、新会话、工具调用均不会恢复。仅点「连接并恢复自动」才重新开启。若面板提示保存失败，须在重载前重试。两端独立暂停，彻底停止时两端都要操作。直接断开宿主中的隧道会触发自动重建。

激活后每 15 秒核对主机在线状态及隧道列表，匹配则复用，发现监听消失时尝试重建。离线或连接失败按 2、4、8、16、32、60 秒退避，随后每 60 秒重试。计时只在脚本存活期间有效。配置变更立即重新核对，先清理上次管理的旧映射，再使用新设置。端口被其他映射占用时保留该映射并报错。重连不探测应用层，不重放文件写回或命令。

## 初始化和绑定

使用真实绝对路径，项目须在普通 Git 分支上且至少有一次提交。默认状态目录为 `~/.kettu-remote-hand`，可用 `REMOTE_HAND_HOME` 指向另一个私有目录。不要放在工作树内。状态目录权限 0700，密钥文件 0600。先停止本机助手再变更配置。以下命令在各自插件目录执行。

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

3. 可选设置。面板和按需启动各自默认关闭。执行 `node src/cli.mjs panel 43803` 生成独立的 `api.token`，把返回的回环地址填入本机插件的 `apiUrl`，通过本机安全输入将文件内容填入 secret 设置 `apiToken`。命令仅输出地址和文件路径。勿使用项目密钥。用 `panel off` 停用。执行 `node src/cli.mjs auto on` 允许来自已授权目录的 CLI 或 MCP 首次操作启动本机助手，`auto off` 关闭。启动 MCP、打开 HTTP 面板均不会直接启动另一台助手。

4. 第一次建议两端手动前台启动 `node src/cli.mjs serve`，等待 `ready hand 43801` 或 `ready brain 43801`。此时 Brain 可将 main 注册为稳定项目根，等待首次 persistent 准备成功再编辑。若使用自定义端口，初始化命令为 `init hand|brain <port> <peerPort>`。两端在 Kettu 中配对，设置对方主机 ID，各自把本机 peerPort（默认 43802）转发至对方 port（默认 43801）。Hand 发起操作时 Brain 会反向访问 Hand，两个方向都要连通。

5. 停止时先在两端面板暂停映射。前台助手按 Ctrl+C，自动启动的助手需先核实私有目录 `serving` 记录的 PID 与本机助手一致，再发 SIGTERM。助手不会修改 Kettu 的暂停状态。若异常退出后残留 `starting`、`serving` 或 `control.sock`，确认原进程已退出再人工处理。启动和升级不会自动移走旧 socket、终止或替换其他进程。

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

2. **Brain 的 Claude / Codex 主导**。在 Brain 的 main 根直接调用 `hand_prepare` 或 CLI 的 `prepare`。用户用返回的 Mac mini 绝对任务路径打开「本地模式」顶层会话，避免再次创建 worktree。手动打开会注册为独立项目，侧栏会多一条临时项目，可归组。常驻模式使用返回的 main 本身，独立模式仅使用返回的任务目录。具备原生工具权限的顶层会话可反向派发到另一台主机，自动派出的子会话不能再次派发。子会话执行 Hand 命令可直接用 `hand_run`，无须另派会话。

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

除 prepare 外，Hand 从真实根调用时必须传 task，Brain 从常驻根或独立任务根调用时禁止传 task。助手只匹配真实 cwd，拒绝子目录、任意项目参数、绝对文件路径或额外 argv。stdio MCP 和 CLI 使用私有 Unix socket。首次准备和刷新返回的 transferred、bytes、batches 统计拉取的正文，未计清单、协议开销和去重命中。

## 用面板完成一次写回

1. 在「远程助手」中选择已配对电脑。两端隧道连接后，点「检查助手与授权项目」。面板只会列出本机助手授权的项目。打开项目，绑定为常驻镜像或独立任务。绑定只保存面板偏好，切换模式或解绑均保留已有任务。
2. 在项目页确认准备镜像。常驻模式复用固定路径，独立模式每次创建新任务。从任务详情核对 Brain 路径，在 Brain 手动打开该目录。已存在的任务也可从任务列表进入。
3. 常驻任务用「刷新常驻镜像」拉取安全变化。编辑后点「检查差异与冲突」，逐项选择「预览此文件」。只有 ready 且能完整显示的补丁提供写回按钮。确认后只写回该路径，再检查差异。文件变化或预览失效后需重新检查。
4. 暂停或改设置会使旧页面失效。请求超时、断线或途中暂停时，助手可能已经执行。先回首页查看授权任务、核实双方文件，确认结果后再清除提示。自动重连不会重放操作。

## 本机面板接口

仅在本机显式启用后监听 IPv4 回环。向 `apiUrl` 的 `/v1` 发送 POST，使用 `Authorization: Bearer <apiToken>` 与 `Content-Type: application/json`。响应为 `{value}` 或 `{error}`。面板令牌可访问本助手所有已绑定项目，应当像项目凭据一样保护。

- `{op:"list"}` 返回 role、version、projects，各项目含 project、root 和已就绪 tasks。Brain 任务含 path。
- prepare 传 project、mode，返回 task、mode、path、rev。status、refresh 传 project、task。refresh 只适用于 persistent。
- diff 另传单项 paths，apply 再传同一项和本次 review。助手绑定项目、任务、路径、版本和两端文件状态，复核后仅写 ready。面板 review 五分钟有效，限一次，重启失效。面板无命令和 cwd 接口。
- 请求最多 16 KiB，结果最多 256 KiB。助手处理超时 90 秒，面板每次网络等待最多 20 秒。列表最多 200 行，补丁含 Markdown 围栏最多 20,000 字符，写回确认文案最多 300 字符。超限时停止并提示使用 CLI，禁止依据截断内容写回。超时或断线时操作可能已经执行，先查状态，禁止自动重放。

## 安全边界与恢复

- 仅监听 IPv4 回环。每个项目独立密钥，AES-256-GCM 绑定版本、项目、方向和请求，时间窗 60 秒并去重。两机需要校时。对端持有项目密钥即可操作该项目。同一系统用户下的进程不受此模型隔离。
- Hand 读取当前工作树，包含暂存后的编辑和未忽略的未跟踪文件。按仓库 Git 忽略规则及 src/files.mjs 过滤 .git 前缀、.env、常见凭据、私钥、部分工具配置、依赖、构建目录、二进制和链接。初始 skipped 不包括名称及忽略规则过滤。不要依赖全局 Git 忽略。过滤无法识别任意源码或命令输出中的秘密。
- 支持普通 UTF-8 文本，单文件最多 4 MiB，清单最多 12,000 项、128 MiB。两端仍扫描文件并交换哈希清单。Brain 按项目缓存 SHA-256 正文，首次及后续拉取每批最多 256 项、4 MiB。status 不传文件正文，diff 用本地缓存生成所选补丁（旧任务可按需读取旧基线），apply 只回传选中且需写入的正文，每次最多 4 MiB。diff 原文合计上限 8 MiB，单条协议消息上限 32 MiB，CLI 和隧道单次请求超时 120 秒。
- 常驻首建要求 main 工作树、索引和 HEAD 树为空。旧主仓已有内容会拒绝填充，可继续用独立任务。初次传输完成并复核后才落盘，未就绪任务不列出。常驻首建中断后人工再次 prepare 仅补齐缺失内容，检测到已有文件不同会停止。独立任务始终新建，不清理旧任务。不要在镜像提交或切换 HEAD。
- Hand 持有任务基线。同分支普通提交后重新核对实际文件。镜像独有修改为 ready，本机独有修改为 hand-only，双方相同为 same，双方不同为 conflict。refresh 保留 ready 和 conflict，仅拉取安全的本机变化并核实 same。不会自动合并、删除、改名或修改权限。遇到删除、切分支或无法可靠读取时停止，保留双方文件，先人工核查。
- 每个真实根只运行一个 Hand 助手。两模式在同一助手内串行复核、写回和推进基线。Hand 不执行 add、commit、checkout。每文件同目录临时替换或排他新增，多文件无崩溃回滚。断线后先查 status，已相同的路径可手动 refresh 或通过 CLI/MCP 对明确核实的路径 apply（不带 review）推进基线，剩余 ready 重新预览后再授权。外部编辑器和 Git 不参与锁，避免写回时并行编辑、替换目录或切分支。替换不保证保留 ACL 和扩展属性。
- 命令使用 Hand 固定可执行文件、参数、cwd 和精简环境，15 秒超时，输出上限 64 KiB。仅授权可信命令，避免解释器、交互程序和后台服务。测试脚本可能执行写回代码。超时后人工核查，助手不自动重试。
- 无自动清理。保留所需差异后才可人工移除独立 worktree。两端状态记录、Brain 缓存和 Git 对象仍可能包含历史代码，请保护并自行管理保留期。
