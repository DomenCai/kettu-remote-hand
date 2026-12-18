# Kettu Remote Hand 0.5.8

用另一台电脑上的 Claude、Codex 等账号，改这台电脑上的项目。

```mermaid
flowchart LR
  A["项目所在的电脑（源电脑）<br/>真实 Git 项目、公司凭据<br/>测试、构建、Git 在这里跑"] <-- 自动同步文本文件 --> B["干活的电脑（镜像电脑）<br/>本地镜像，用本机账号的 agent 改代码"]
  B -- hand_exec 执行命令 --> A
```

## 四步上手

1. **两台电脑都装好。** 两台 Mac 都用 Kettu 0.1.83 或更高版本，先在 Kettu 里配对，允许端口转发；都要有 Node.js 22+ 和 Git。在 Kettu 从 GitHub 安装 `DomenCai/kettu-remote-hand`（两台必须同一来源），启用脚本、MCP 和 Skill。然后打开「远程助手」面板，按页面提示：
   - 在插件设置里手动保存「本机助手地址」`http://127.0.0.1:43813`（每台电脑一次，插件更新不会清掉；Kettu 只认手动保存的地址）；
   - 点「安装本机助手」，面板会开一个会话让 agent 调用 `hand_setup`，在会话里批准这次工具调用；10 分钟内回面板点「刷新」。没有可用 agent 时，按「其他安装方式」复制命令在终端运行。
2. **在源电脑上配对。** 面板点「配对电脑」，选干活的电脑，再选信任档（必选，没有默认值）：
   - **完全信任**：对方可镜像本机任意 Git 项目，并能以本机当前用户身份执行任意命令（可读写本机任何文件、使用本机 Git 凭据）。只给你自己的电脑。
   - **按项目授权**：对方只能镜像列出的项目；打开「允许执行命令」的项目才能跑测试、构建和 Git。

   对方会自动应答，不用在对方电脑上操作，但对方的 Kettu 要开着。
3. **在干活的电脑上镜像一个项目。** 面板点「镜像一个项目」，从列表里选源电脑的项目（列表来自源电脑在 Kettu 里开过会话的项目），也可以手填路径。镜像放在 `~/Mirrors/<源电脑在 Kettu 里的名字>/<项目目录名>`。建好后 Kettu 弹出确认卡，确认后镜像就加成了 Kettu 项目；当时没加的，在镜像页点「添加为 Kettu 项目」。
4. **在镜像项目里开会话。** 在侧边栏打开镜像项目，用任意 agent 直接提需求。想看这次对话改了什么，打开面板镜像页的「会话改动」。

面板首页最上面一行「下一步」会按当前状态提示该做什么。

0.5.x 与 0.4.x 不兼容。它不读取，也不删除旧目录 `~/.kettu-remote-hand`；旧助手停用后可以自行删除该目录。插件升级后不用重装本机助手：打开面板时，本机助手会自己换成新版本（从 0.5.4 起支持）；agent 会话启动时，插件的 MCP 也会自动修复。

卸载插件不会清掉本机助手的数据（`~/.remote-hand` 里的配对和镜像记录），重装后仍然在。不要的配对在电脑详情里撤销，不要的镜像在镜像页「移除镜像」。

## 日常使用

- **自动同步。** 会话开始和每次发消息时，从源电脑拉取。每轮结束时双向同步。面板的镜像页可以暂停自动同步。
- **冲突。** 两边改了同一文件，且内容不同，就是冲突。冲突两边都不写，交给 agent 用 `hand_diff` 看、用 `hand_resolve` 处理，不需要人逐个确认。人可以在面板查看待同步文件、差异和同步日志。
- **不写回的改动。** 二进制只在源电脑，镜像里新建或修改的二进制不会写回。看图用 `hand_view`；改二进制用 `hand_exec` 在源电脑完成。符号链接改动、源电脑 Git 忽略的路径、删除未跟踪文件、超过 16 MiB 的文本，也都不写回，在面板上标为「不写回」。
- **命令。** 测试、构建、Git 一律用 `hand_exec` 在源电脑真实项目根执行，不要求两端一致。需要源电脑看到镜像的改动时，先 `hand_sync push`。不能执行时报告，不在镜像电脑上回退执行。
- **agent 怎么知道这是镜像。** 镜像会话的第一条消息会附上一段「Remote Hand 镜像说明」（插件的发送前钩子，对 Claude、Codex 等所有 agent 都有效）；Claude 另外会加载镜像专用的 `CLAUDE.local.md`。
- **镜像不是 Git 仓库。** 真实的 Git 只有源电脑上那一份；在镜像里跑 `git` 会直接报错，agent 会改用 `hand_exec`。镜像里有一份镜像专用的 `CLAUDE.local.md`，不同步。0.5.3 及以前建的镜像里有一个只存同步快照的 `.git`，升级后第一次同步时自动删除（只删作者是 Remote Hand 的）。
- **这次对话改了什么。** 推送按 Kettu 会话归属：轮次结束的推送带会话 id，agent 自己发起的推送归到镜像当前的会话。面板镜像页「会话改动」按会话列出，点进去依次是：
  1. 总表：每个文件的变化（新增、修改、删除、改回原样）和增删行数；
  2. 每个文件的净变化：「这次对话第一次推送前 → 最后一次推送后」，只带 1 行上下文；新增文件最多显示 80 行，删除只写行数；
  3. 推送记录：每次推送的时间、触发和文件。

  只算从镜像推出去的改动，从源电脑拉来的不算；冲突处理写回的内容不计入净变化。同一镜像同时开两个会话时，agent 自己发起的推送可能归错会话。同步日志里每次推送也能看到同样格式的差异。
- **派发。** `hand_info` 返回源电脑的 `hostId` 和 `handRoot`，可用于 `start_session` 把工作派回源电脑上的 agent。派发前先 push。

## 面板

在 Kettu 搜索「远程助手」，或在侧边栏打开面板。

| 页面 | 内容 |
| --- | --- |
| 首页 | 下一步提示、本机助手、配对进度、已配对电脑（双向权限、隧道、自检）、镜像（状态、冲突和待推送数、最近同步）、运行中的命令 |
| 安装本机助手 | 让 agent 安装（一键开会话）、终端命令（后备，带复制按钮），检查本机助手 |
| 电脑详情 | 双向权限、隧道、自检；修改授权、逐个项目开关执行权限、撤销配对 |
| 镜像 | 目录、计数、最近同步、当前差异；立即同步、暂停或恢复自动同步、添加为 Kettu 项目、移除镜像（镜像文件夹被删后显示「目录已删除」） |
| 会话改动 | 按 Kettu 会话列出这次对话推送到源电脑的改动；点进去是总表、每个文件的净变化和推送记录 |
| 待同步、差异 | 还没同步的路径、状态和原因，三方差异；已写回的改动看「会话改动」 |
| 同步日志 | 每次同步的触发、方向、推送、拉取、冲突、不写回清单，分页 |
| 命令记录 | 命令状态、输出首段和末尾，可取消 |

只有配对、授权和取消命令要在面板上操作。同步和冲突处理都由 agent 完成。

## 排错

- **面板显示「本机助手未就绪」。** 点「安装本机助手」，按页面说明再装一次。安装是幂等的，会修复 LaunchAgent 并重启助手。
- **面板提示认领窗口已关闭。** 常见于重装插件后：面板的令牌丢了，助手还记着旧令牌。按「安装本机助手」页再装一次，会重新打开 10 分钟的认领窗口，窗口内新面板的认领会替换旧令牌。想立刻作废旧令牌，在终端命令里把 `setup` 换成 `setup --reset-panel`。
- **配对停在「等待对方」。** 确认对方电脑在线、Kettu 开着，且从同一 GitHub 来源安装并启用了本插件。看对方面板首页有没有「收到…的配对邀请」，失败时那里会写原因。之后在本机点「清除提示」，重新配对。
- **`hand_*` 报连接失败。** 先调用 `kettu_remote_hand__ensure_tunnel({})`。仍失败时，打开面板看对方是否在线、自检是否通过。两台电脑的时钟需同步（误差在 60 秒内）。
- `node src/cli.mjs status` 显示本机助手状态。

## 开发与测试

运行时无 npm 依赖。

```sh
npm test                          # 助手、同步、MCP 与面板全部测试
node --test test/panel.test.mjs   # 只跑面板测试
npm run bundle                    # 生成 dist/remote-hand/ 独立插件目录
```

面板测试在 Node VM 中运行 `sh.kettu/main.js`，用假 Kettu 宿主和按下面接口实现的假助手驱动，覆盖认领、配对转交、隧道、会话触发和全部视图。助手测试使用临时目录、随机端口和 `REMOTE_HAND_NO_LAUNCHD=1`，不碰真实的 LaunchAgent 和状态目录。

## 安全边界

- 助手只监听 IPv4 回环。设备之间用配对时 X25519 派生的密钥，以 AES-256-GCM 加密每个请求。请求带 60 秒时间窗，并防重放。撤销配对后立即失效。
- 只有镜像电脑会访问源电脑，源电脑不访问镜像电脑。所有写入源电脑的操作都受源电脑授权约束。
- 同步按源电脑的 Git 忽略规则过滤，不同步 `.git`、`.env`、常见凭据和私钥。这一过滤识别不了源码或命令输出中的任意秘密。
- 推送删除只删除源电脑上被 Git 跟踪的文件，保证可从 Git 找回。永远不会因为镜像里没有某个二进制而删除源电脑上的它。
- `hand_exec` 以源电脑当前用户身份运行登录 shell，工作目录不构成沙箱。只对完全可信的电脑开放。

## 面板接口

面板脚本（`sh.kettu/main.js`）与本机助手（`src/`）只通过下面的接口交互。

### 默认端口与目录

- 状态目录 `~/.remote-hand`（`REMOTE_HAND_HOME` 覆盖），0700；文件 0600。与旧版 `~/.kettu-remote-hand` 完全无关，不读也不删旧目录。
- 隧道端口 `43811`：每个助手都在 127.0.0.1 监听，接收已配对对端经 Kettu 端口转发发来的加密请求。
- 面板端口 `43813`：127.0.0.1，只供本机面板调用。
- 镜像根默认 `~/Mirrors/<源电脑在 Kettu 里的名字>/<项目目录名>`，重名加 `-<6位短哈希>`。面板每次刷新都把对方在 Kettu 里的电脑名同步给助手；在 Kettu 里改名后，新镜像用新名字，已有镜像的目录不动（搬动会让 Kettu 项目和会话的路径失效）。

### 面板 HTTP 接口

- `POST http://127.0.0.1:43813/v1`，`Content-Type: application/json`，请求体 ≤ 64 KiB，响应 ≤ 256 KiB。
- 认证：`Authorization: Bearer <token>`。token 为 64 位小写十六进制，由面板生成并认领（见 claim）。
- 未认证、方法或路径不对、带 `Origin` 头：一律 `403` 且响应体恰为 `{"error":"denied"}`。
- 成功：`200 {"value": ...}`；业务失败：`200 {"error": "<中文可读原因>", "code": "<code>"}`。
- code 取值：`invalid`（参数错）、`unknown_peer`、`unknown_mirror`、`revoked`（对端已撤销）、`forbidden`（档位不允许）、`offline`（隧道不通或对端助手无响应）、`busy`、`conflict`、`not_found`、`internal`。
- 单次请求助手处理不超过 20 秒；可能更久的操作（建镜像、同步）一律异步：立即返回，进度从 `overview` / `mirror` 读。

#### claim（唯一不带 Authorization 的业务请求）

`{"op":"claim","token":"<64 hex>"}`

- 认领窗口开放时成功，替换已有令牌（旧令牌随即失效），返回 `{"value":{"device":{"id","name"}}}`，窗口随即关闭；助手只保存 token 的 SHA-256。
- 认领窗口 10 分钟，由 `hand_setup` 或 `node src/cli.mjs setup` 打开（每次都开）；MCP 启动时的自动修复只在从未认领时打开。`node src/cli.mjs setup --reset-panel` 另外立即作废已认领令牌。
- 窗口关闭：`{"error":"…","code":"forbidden"}`（HTTP 200）。

#### overview

`{"op":"overview"}` →

```json
{
  "version": "0.5.8",
  "device": { "id": "…", "name": "MacMini" },
  "peers": [{
    "id": "<对端设备 id>",
    "hostId": "<Kettu 主机 id>",
    "name": "DomenCai-MBP",
    "pairedAt": 1765900000000,
    "granted": { "level": "full" } ,
    "received": { "level": "projects", "projects": [{ "root": "/Users/x/proj", "exec": true }] },
    "port": 43811,
    "tunnelPort": 51234,
    "check": { "ok": true, "at": 1765900000000, "error": null }
  }],
  "mirrors": [{
    "id": "<8-32 位 [a-z0-9-]>",
    "peer": "<对端设备 id>",
    "root": "/Users/me/Mirrors/MBP/proj",
    "handRoot": "/Users/x/proj",
    "state": "ready",
    "autoSync": true,
    "counts": { "push": 0, "pull": 0, "conflict": 0, "notWritten": 0, "binary": 12, "skipped": 0 },
    "lastSync": { "at": 1765900000000, "trigger": "turn", "direction": "both", "ok": true, "error": null }
  }],
  "jobs": [{ "mirror": "<id>", "job": "<job>", "command": "pnpm test", "started": 1765900000000, "status": "running" }]
}
```

- `granted`：本机授予对端的权限（本机是对端的 hand），未授予为 `null`。`received`：对端授予本机的权限（本机是 brain），为 `null` 表示对端没有给本机任何权限。
- `level`：`"full"` 或 `"projects"`；仅 `projects` 带 `projects` 数组。
- `port`：对端助手的隧道端口（配对时对端告知）；`tunnelPort`：面板最近一次登记的本机转发端口，未登记为 `null`。仅 `received` 非空时面板需要为该对端开隧道。
- `check`：最近一次连通自检，未做过为 `null`。
- mirror `state`：`"creating"`（首次拉取中）、`"ready"`、`"error"`；`lastSync` 未同步过为 `null`。
- `counts` 为最近一次比对结果；`notWritten` 为镜像上产生但不会写回的项（二进制、链接改动、源电脑忽略的路径）；`binary` 为只在源电脑上的二进制文件数。
- `jobs` 只列 running。

#### 配对（只由源电脑发起；消息体经面板用 `remote.stream` 原样转交，助手不关心传输）

所有 `message` 都是不透明 JSON 对象（面板只转发，不解读），单条 ≤ 16 KiB。

面板按 `remote.message` 的 `fromHostId` 回发，它从 Kettu 0.1.83 起是发送方的主机 id（更早的版本给设备 id，配对会失败并提示升级）：

- 源电脑生成 32 位十六进制配对号 `pair`，发 `{step:"offer", pair, message:M1}`，之后只认来自目标电脑、`pair` 相同的应答。
- 镜像电脑以 `fromHostId` 调 `pairAccept`，回 `{step:"answer", pair, message:M2}`。
- 源电脑回 `{step:"confirm", pair, message:M3}`。镜像电脑以 `fromHostId` 调 `pairConfirm`；主机 id 被换掉时握手证明对不上。
- 失败时回 `{step:"error", pair, error}`。配对后的授权变更通知为 `{step:"refresh", from:<发送方助手设备 id>}`，接收方按 `peer.id` 找到对方。

1. 源电脑：`{"op":"pairStart","hostId","hostName","level","projects"?}` → `{"value":{"message":M1}}`。`level` 必填（`full`/`projects`）；`projects` 为 `[{root, exec}]`，`level=projects` 时必填且非空，root 为源电脑绝对路径（须为 Git 工作树根，realpath 后存）。M1 10 分钟内有效。
2. 镜像电脑：`{"op":"pairAccept","hostId":"<源电脑的 Kettu 主机 id>","message":M1}` → `{"value":{"message":M2}}`。
3. 源电脑：`{"op":"pairComplete","hostId","message":M2}` → `{"value":{"peer":<peer 对象>,"message":M3}}`；此时源电脑已落盘。
4. 镜像电脑：`{"op":"pairConfirm","hostId","message":M3}` → `{"value":{"peer":<peer 对象>}}`；此时镜像电脑已落盘。
- 同一 hostId 已配对时 pairStart 返回 `invalid`（先 revoke/forget）。
- 密钥：X25519 + HKDF-SHA256，绑定双方设备 id、双方 hostId 和完整握手记录；M2/M3 各带用派生密钥算的 HMAC 证明，校验失败返回 `invalid`。授权内容（level/projects）包含在 M3 里并受 HMAC 保护。

#### 授权管理（源电脑）

- `{"op":"grant","peer","level","projects"?}` → `{"value":{"peer":…}}`：修改本机授予该对端的档位，立即生效。
- `{"op":"rename","peer","name"}` → `{"value":{"peer":…}}`：把对端的名字改成它在 Kettu 里的电脑名，用于新镜像的目录名和显示。
- `{"op":"revoke","peer"}` → `{"value":{}}`：删除与该对端的设备对密钥和全部授权（双向），对端之后所有请求失败（code `revoked`）。
- `{"op":"forget","peer"}`（镜像电脑侧）→ `{"value":{}}`：本机删除该对端及其密钥；本机镜像目录保留但标为 `error`。

#### 隧道登记（镜像电脑）

- `{"op":"tunnel","peer","localPort"}` → `{"value":{}}`：面板用 `remote.forward.open({hostId, remotePort: peer.port})` 打开转发后，把 Kettu 分配的本机端口告诉助手；助手持久化。`localPort: null` 表示已关闭。
- `{"op":"check","peer"}` → `{"value":{"ok","at","error","level","projects"?}}`：经隧道做一次双向认证往返，同时取回对端当前授予本机的权限（更新 `received`）。不通时 `ok:false` 且 `error` 为中文原因（不是 HTTP 错误）。

#### 镜像（镜像电脑）

- `{"op":"peerProjects","peer"}` → `{"value":{"level","projects":[{root, exec}],"known"?}}`：经隧道取对端当前授予本机的权限。`full` 时 projects 为空数组，`known` 为对端面板上报的项目根目录列表（可能为空，面板此时让用户手填路径）。
- `{"op":"sessionChanges","mirror"}` → `{"value":{"sessions":[{"session","first","last","pushes","files":[…]}]}}`：按会话汇总从镜像推送的改动。
- `{"op":"sessionDiff","mirror","session"}` → `{"value":{"files":[{"path","kind","add","del","text","more"?}],"pushes":[{"at","trigger","pushed"}]}}`：这次对话的净变化。`kind` 为 `added`、`modified`、`deleted`、`unchanged`；`text` 是整理过的差异（无文件头，`@@ 第 N 行 @@`，1 行上下文），新增文件最多 80 行（`more` 为未显示行数），删除和改回原样为空，总量超限时为 `null`。助手为每个会话保留每个文件第一次推送前和最后一次推送后的内容，最多 100 个会话；0.5.5 以前的推送没有记录。
- `{"op":"pushPatches","mirror","entry"}` → `{"value":{"files":[{"path","add","del","text"}]}}`：一次同步推送的差异，格式同上；0.5.4 以前的推送没有补丁。
- `{"op":"upgrade","version"}` → `{"value":{"started":bool}}`：面板发现插件版本比助手新时调用。助手在自己所在插件目录的同级 `v-*` 目录里找 `plugin.json` 版本相同的那份，以独立进程运行它的 `cli.mjs repair`，重新注册 LaunchAgent 并替换本进程；找不到时 `not_found`。版本相同时 `started:false`。
- `{"op":"knownProjects","roots":[…]}`（源电脑）→ `{"value":{"known":[…]}}`：面板上报本机在 Kettu 里开过会话的项目目录（≤200 个），助手只保留 Git 工作树根、去掉本机镜像目录，完全信任的对端自检时随权限一起取回。
- `{"op":"mirrorCreate","peer","handRoot","name"?}` → `{"value":{"mirror":<mirror 对象>}}`，立即返回 `state:"creating"`，后台首次拉取。`name` 可选，用于同一源项目建第二份镜像。mirror 对象在镜像文件夹不存在时带 `missing:true`。
- `{"op":"mirrorRemove","mirror"}` → `{"value":{"root"}}`：等当前同步结束后，删除这条镜像的记录、同步数据和命令记录；镜像文件夹不删。
- `{"op":"mirror","mirror"}` → `{"value":{"mirror":<mirror 对象>,"changes":[{"path","state"}],"log":[<最近 20 条同步记录>]}}`。change `state`：`push`、`pull`、`conflict`、`notWritten`（另带 `reason`：`binary`/`symlink`/`ignored`/`untracked_delete`/`too_large`）。
- `{"op":"syncLog","mirror","before"?}` → `{"value":{"entries":[…],"more":bool}}`，每页 50 条，按时间倒序。entry：`{"id","at","trigger","direction","ok","error","pushed":[path],"pulled":[path],"conflicts":[path],"notWritten":[path]}`；单条文件清单最多 200 项，超出带 `"truncated":true`。
- `{"op":"fileDiff","mirror","path"}` → `{"value":{"path","state","diff"}}`：只读统一 diff（基线 → 镜像、基线 → 源电脑两段），diff 文本 ≤ 20000 字符，超出截断并带 `"truncated":true`。
- `{"op":"sync","mirror","direction"}` → `{"value":{"queued":true}}`：`direction` 为 `pull`/`push`/`both`，trigger 记为 `panel`。
- `{"op":"syncPath","path","direction","trigger","session"?}` → `{"value":{"queued":bool}}`：面板在会话事件时调用。`session` 为 Kettu 会话 id，助手记为该镜像当前的会话，本次及之后 agent 发起的推送都归到它。`path` 是 Kettu `SessionInfo.project`；助手找出 root 等于或包含该路径的镜像，`autoSync` 为 true 时排队同步，否则 `queued:false`；不是镜像时 `queued:false`（不报错）。`trigger`：`session`（会话开始/发送消息）、`turn`（一轮结束）。
- `{"op":"autoSync","mirror","enabled"}` → `{"value":{}}`。
- 命令记录：`{"op":"jobs","mirror"}` → `{"value":{"jobs":[{job, command, started, status, exit, signal}]}}`；`{"op":"job","mirror","job"}` → `{"value":{job, command, started, status, exit, signal, stdout, stderr, stdoutTail, stderrTail, truncated}}`（stdout/stderr 为首段，≤ 16384 码元）；`{"op":"cancel","mirror","job"}` → `{"value":{job, status}}`。

### 面板侧的触发约定

- `session.started`、`session.beforeSend`：`syncPath(direction:"pull", trigger:"session", session)`。
- `session.turnEnded`：`syncPath(direction:"both", trigger:"turn", session)`。
- 首页发现 `overview.version` 与面板版本不同时调用 `upgrade`，一分钟内不重复；失败时在「本机」一行显示原因和「更新本机助手」入口。
- 面板对每个 `received` 非空的对端维护一条 `remote.forward` 隧道，变更时调用 `tunnel`。
- `session.beforeSend`：会话所在目录在某个镜像内时，每个会话的第一条消息附上「Remote Hand 镜像说明」（源项目位置和命令、Git、二进制、冲突的规则），让不读 `CLAUDE.local.md` 的 agent（如 Codex）也知道这是镜像。
- 有对端获得完全信任时，面板每次核对隧道都用 `sessions.list` 取本机会话的项目目录，调用 `knownProjects` 上报。
