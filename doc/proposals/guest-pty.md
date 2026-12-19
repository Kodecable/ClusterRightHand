# Guest PTY 设计方案

**状态：** 已实现

## 1. 概述与目标

当前 ClusterRightHand 的交互式终端（[Terminals](../design/pty.md)）只有一种来源：`crhs` 向已纳管的 `crha` 节点下发 `pty.open`，由节点拉起 shell。

本方案新增一种反向接入的临时终端类型——**Guest 终端（Guest PTY）**：

1. 用户（通过 WebUI/API）或 Agent（通过 `pty_open`）在 `crhs` 上创建一个不关联任何节点的 guest 终端，生成一条一次性邀请链接（invite URL）。
2. 终端用户在任意一台机器（笔记本、跳板机、容器等，无需安装或注册 `crha`）上执行 `crhu pty <url> [command ...]`，经本地确认后启动 PTY 进程并接入 `crhs`。
3. 接入后，WebUI 查看者与 Agent 工具（`pty_read`、`pty_scan_style`、`pty_watch`、`pty_write`、`pty_resize`、`pty_close`）复用现有的无头终端模拟器与交互链路。

同时，明确 **`crhu` 的定位**：从单一的离线签名工具升级为**面向最终用户（end user）的 CLI 工具（utility）**，离线签名与 guest 接入均为其子命令；`crhu` 与 `crha` 共享同一 Go 代码库与 CRH 协议栈。

全文围绕四条主线展开，后续各节均是它们的推论：

| 主线 | 含义 |
|---|---|
| **Guest 是独立的授权对象** | 规则用独立方法 `guest.pty.create` / `guest.pty.io` 区分，审批、展示、宿主类型都以 host 判别联合表达；不依赖 node 字段缺失或空 target。 |
| **进程绑定即会话** | `crhu` 的临时密钥只活在一个进程内，一个进程只托管一个 target；因此 guest 协议不需要对账，只需少量幂等的状态事件。 |
| **一个阶段一个计时器** | 每个生命周期阶段只由一个计时器约束；guest "是否在场"只由控制连接决定；只有显式拒绝或超时才关闭终端。 |
| **服务端不持有可用秘密** | 只存 `SHA-256(secret)`；链接只在创建时返回一次，丢失时重新签发而不是回读。 |

---

## 2. 核心设计原则与硬边界

1. **绝不作为节点（node）管理**
   - Guest 连接拥有独立的 WebSocket 路径、Noise prologue、服务端接收器（`GuestServer` / `GuestHub`）、内存表与 TypeScript branded type（`GuestId` 与 `NodeId` 隔离）。
   - 不写入 `nodes` 表，不进入节点列表、节点组、节点访问授权、trust summary、metrics 或任务调度；节点规则（带 `nodes` 或 `method: pty.*`）绝不匹配 guest。
2. **双向受限：只能管理已绑定的单个终端，不能打开新终端**
   - Guest 协议 profile **不包含 `pty.open`**。`crhs` 无法命令 `crhu` 启动新进程或创建新终端。
   - `crhu` 无法在 `crhs` 上创建终端；每条邀请只绑定一个已存在的终端，一个 guest 会话只服务该终端。
3. **运行命令完全由 `crhu` 本地控制**
   - `crhs` 创建 guest 终端时不允许指定 `argv`，也不支持 `privileged`。
   - 具体执行什么进程完全由用户在本机命令行决定（`crhu pty <url>` 默认本地 shell，或 `crhu pty <url> -- htop`），且启动前需本地确认。
4. **协议共享与"同名同义"原则**
   - Guest 协议是 CRH 协议的一个 **profile**，共享 `CBOR-CORE-INT-v1` 编码规则、帧模型、`Peer` 与交集协商机制。
   - 所有命令/事件在全局注册表中唯一定义 codec、方向与语义；同一名字在不同 profile 中可以有不同的 required/optional 级别，但**严禁同名而语义、参数或方向不同**。语义不同的需求使用新名字（如 `guest.accept`）。
5. **面向未来扩展**
   - 邀请不硬编码 `ptyId`，握手响应的 `target` 为判别联合；客户端在握手中声明能托管的 target 种类，服务端只发送声明过的变体。
   - 长期底线：只有不涉及节点身份、节点信任模型或受管任务执行的能力，才允许进入 guest profile。

---

## 3. 协议设计（CRH Guest Profile）

### 3.1 版本、端点与 Noise Prologue

沿用 `Sec-WebSocket-Protocol: crh.<major>` 机制（不匹配返回 HTTP `426` 与 `CRH-Served-Majors`）。Guest profile 作为当前 major 的增量 minor 引入：`PROTOCOL_MINOR` 由 2 升至 3（TS `packages/protocol` 与 Go `client/internal/protocol` 同步）。

通过独立路径与独立 Noise prologue 实现密码学层面的硬隔离：

| 连接类型 | WebSocket 路径 | Noise Prologue |
|---|---|---|
| Node 控制连接（现有） | `/agent` | `"crh/<major>" \|\| challenge` |
| Node 数据连接（现有） | 见 [Protocol](../design/protocol.md#data-connections) | `"crh-data/<major>" \|\| challenge` |
| Node 终端数据连接（现有） | `/agent/pty` | `"crh-pty/<major>" \|\| challenge` |
| **Guest 控制连接（新增）** | `/guest` | `"crh-guest/<major>" \|\| challenge` |
| **Guest 终端数据连接（新增）** | `/guest/pty` | `"crh-guest-pty/<major>" \|\| challenge` |

- `ServedMajor` 新增 `guestPrologue` 与 `guestPtyPrologue`；**只有当前 major 提供 guest 服务**，旧 major 的 upgrade-only 条目不设这两项。
- 旧版 `crhs` 对 `/guest` 返回 404，`crhu` 据此提示"服务端版本不支持 guest 终端"。

### 3.2 注册表分层与命令集

改造 `packages/protocol/src/registry.ts`（及 `client/internal/protocol/` 对应定义）为两层结构：

1. **全局名字定义表**（`COMMANDS` / `EVENTS`）：每个名字只定义一次 codec、方向和语义，由 `test/interop/` 共享 fixture 校验。
2. **Profile 表**：每种连接类型各自的 `required` 与 `optional` 名字集合；`negotiateCommands`、Go 侧 `OfferedNames()` / `RequiredNames()` 改为按 profile 取值。

| 名字 | 方向 | `crha` profile | `guest` profile | 说明 |
|---|---|---|---|---|
| `ping` | client → crhs | required | **required** | 原样复用 |
| `pty.resize` | crhs → client | optional | **required** | 原样复用 |
| `pty.close` | crhs → client | optional | **required** | 原样复用；本地收尾见 §4.5 |
| `pty.exited` | client → crhs | optional | **required** | 原样复用；可幂等重发 |
| `guest.accept` | client → crhs | — | **required** | 新增，命令（有响应），body `[target_id: text]`：本地进程已成功启动，收到响应后再拨号 `/guest/pty` |
| `guest.decline` | client → crhs | — | **required** | 新增，body `[reason: open name]`：`user_declined` / `spawn_failed` / `no_tty` |
| `pty.open`、`pty.list` | — | optional | — | 不在 guest profile 中 |
| `hello`、`task.*`、`facts`、`node.status`、`trust.summary`、`metrics.collect` 等 | — | 原状 | — | 不在 guest profile 中 |

**为什么 guest profile 不需要 `pty.list`**：节点侧 `pty.list` 是 hello 后的对账，用来发现 `crha` 重启后遗失的终端。Guest 的密钥只存在于一个 `crhu` 进程内存中，`crhu` 重启即无法恢复旧会话，"客户端遗忘终端"的场景不存在；客户端只需在每次握手后重发自己的当前状态（见下）。节点对账逻辑因此完全不受影响。

**协商规则**：

- 服务端以 guest profile 的 `required ∪ optional` 与客户端所报名字求交集；缺任一 required 名字则拒绝握手。
- 客户端多报的名字**被忽略**，不因此拒绝握手（保持 minor 的增量兼容）。
- 收到未协商的命令/事件属于协议错误，关闭连接（现有 `Peer` 行为）。

**幂等重发规则**：每次控制连接握手成功后，`crhu` 按本地状态重发：

| 本地状态 | 重发 |
|---|---|
| 等待用户确认 | 不发送 |
| 已启动、未退出 | `guest.accept` |
| 已退出 | `guest.accept`，然后 `pty.exited` |
| 已拒绝 | `guest.decline` |

服务端对重复事件不做任何操作。同一会话中 `guest.accept` 必须先于 `pty.exited`，否则视为协议错误；由于 `crhu` 在进程启动成功后立即发送 `guest.accept`（§4.6），此约束总能满足。

### 3.3 握手与身份认证（Noise IK + 一次认领 + 临时公钥绑定）

传输层复用现有的 `WS(S) + 32B 随机 server challenge + Noise IK`（零额外 RTT，防重放）。

1. **首次认领（Claim）**
   - `crhu` 启动时在内存中临时生成一对 X25519 静态密钥（不落盘，进程退出即销毁）。
   - `crhu` 使用邀请中的 `crhs` 公钥发起 Noise IK 握手，在加密的 `message 1` payload 中提交 `secret`。
   - `crhs` 依次：校验字段与 `targets`（不支持则以 `unsupported_target` 拒绝，**不消费 secret**）→ 以 `SHA-256(secret)` 查找邀请并验证未过期、未认领 → **原子消费**，将 `guestId` 绑定到本次握手的 `remoteStaticKey`，终端进入 `awaiting_guest/claimed`。
   - 若首次握手的响应在途中丢失，`crhu` 以同一密钥继续携带 `secret` 重试：服务端检测到 `SHA-256(secret)` 已消费且已绑定的 `remoteStaticKey` 与当前握手一致时，视为幂等重连并成功返回（不触发冲突告警）；`crhu` 收到首次 `GuestHandshakeResponse` 后才在后续重连中切换为 `secret: null`。
2. **断线重连（Reconnect）**
   - `crhu` 进程存活期间始终使用同一对内存密钥；重连 `/guest` 时 `secret` 为 `null`，`crhs` 按 `remoteStaticKey` 在 guest 会话表中查找已绑定的 `guestId`。
   - 适用于 `claimed` 与 `running` 两个阶段。
3. **数据连接 `/guest/pty`**
   - 握手 payload 复用现有 `PTYConnectionInit`（`[protocolMajor, ptyId, inputReceived]`）与 `PTYConnectionResponse`（`[protocolMajor, outputReceived]`）。
   - 服务端按 `remoteStaticKey` 查找 `guestId`，要求该 guest 的控制连接在线、绑定的 `ptyId` 一致、终端处于 `running` 或 `exited`（后者用于补送尾包），随后复用现有 `PtyWire` 与按字节偏移量续传机制。

**握手结果分类**（决定 `crhu` 是否重试）：

| 类别 | 结果 | `crhu` 行为 |
|---|---|---|
| 终局 | `invalid_invite`（不存在/过期/已认领，对外不区分）、`unknown_guest`（重连时会话不存在，如 `crhs` 重启或终端已关闭）、`unsupported_target`、`guest_disabled` | 不重试，按 §4.5 收尾退出 |
| 暂时 | 网络错误、超时、5xx、`rate_limited` | 指数退避重试 |

### 3.4 Guest 控制连接握手 Payload

沿用 `CBOR-CORE-INT-v1` 确定性 tuple，首字段固定为 `protocolMajor`（供 `peekProtocolMajor` 预检）：

```text
GuestHandshakeInit = [
  protocol_major: uint,
  protocol_minor: uint,
  commands:       list(open name),   # ≤ 64 项
  targets:        list(open name),   # 本客户端能托管的 target 种类，首版 ["pty"]；≤ 8 项
  crhu_version:   text,              # ≤ 64 B
  client_time_ms: int,
  secret:         nullable(bytes),   # 首次认领恰为 32 B；重连为 null
  hostname:       text,              # ≤ 255 B，仅用于审计与 UI 展示（不可信）
]

GuestHandshakeResponse = [
  protocol_major:      uint,
  protocol_minor:      uint,
  commands:            list(open name),
  connection_id:       text,
  server_time_ms:      int,
  guest_id:            text,         # guest 会话 ID（非 nodeId）
  disconnect_grace_ms: uint,         # 运行中断线宽限；crhu 据此决定何时停止重连
  target:              GuestTarget,
]

GuestTarget = [
  "pty",
  [
    pty_id:           text,          # 标准小写 UUID
    rows:             uint,
    cols:             uint,
    scrollback_bytes: uint,
  ]
]
```

- 超出字段上限即为解码错误；整个 Noise 消息仍受现有 65535 字节上限约束。
- **target 扩展规则**：`GuestTarget` 是普通 union，未知 tag 按 [Protocol](../design/protocol.md) 规则是解码错误。服务端只发送客户端在 `targets` 中声明过的变体，因此旧 `crhu` 永远不会遇到未知 tag；新增变体只需新增 target 种类名与对应 optional 命令。

> **全链路 `pty_id` 校验**：从 `crhs` 到 `crha`、`crhu`，所有 `pty_id` 均强制校验为标准小写 UUID（`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`，复用 Go 侧 `protocol.IsUUID` 与 TS 侧对应校验），覆盖 `pty.open` / `pty.resize` / `pty.close` / `pty.exited` / `pty.list` / `guest.accept`、`/agent/pty` 与 `/guest/pty` 握手及 `GuestTarget`。不符合格式的直接拒绝，杜绝控制字符/终端转义注入。

### 3.5 邀请链接格式

```text
crh+guest://<host[:port]><prefix>?key=<base64url(serverPubKey)>#<base64url(secret)>           → wss://<host[:port]><prefix>/guest
crh+guest+insecure://<host[:port]><prefix>?key=<base64url(serverPubKey)>#<base64url(secret)>  → ws://<host[:port]><prefix>/guest
```

- **scheme 只表达传输层**，由 `public_url` 的协议机械推导：`https` → `crh+guest`，`http` → `crh+guest+insecure`。`<prefix>` 为 `public_url` 的路径前缀，`crhu` 在其后拼接 `/guest` 与 `/guest/pty`。
- **来源**：基于系统设置 `public_url` 生成。WebUI 发起且未配置时回退当前请求 origin；Agent 发起且未配置时返回明确错误，提示管理员配置 `public_url`。
- **`key`**：`crhs` 的 Noise 静态公钥（32 字节）。服务端身份由该公钥认证，secret 只在 Noise 加密 payload 中传输，因此即使 `insecure` 传输也具备机密性与服务端认证，仅暴露连接元数据；`crhu` 对 insecure 打印提示。
- **TLS**：默认校验证书；`--tls-verify=none` 与 `crha` 的 `tls_verify` 同名同义，用于自签名部署（安全性同样来自固定的 Noise 公钥）。
- **`#secret`**：32 字节密码学随机值，置于 URL fragment 中，不随 HTTP 请求发出。服务端只存 `SHA-256(secret)`（§5.5）。

---

## 4. 生命周期与状态机

### 4.1 状态

将 `TerminalState` 的 `opening` 重命名为 `pending`，并新增 `awaiting_guest`：

```text
pending | awaiting_guest | running | exited
```

- **`pending`**：`crhs` 尚未完成开启准备（规则审批、提权签名授权或 `pty.open` 在途）。
- **`awaiting_guest`**：guest 邀请已签发，等待 `crhu` 接入与本地确认。子阶段记录在 `host.phase`：
  - `invited`：邀请未认领；
  - `claimed`：已被某个 `crhu` 认领，等待本地确认。
- **`running`**：PTY 进程已运行，可读写、调整尺寸、附加查看者。
- **`exited`**：进程已退出，进入 5 分钟（或最后一个查看者断开）只读保留期。

> 注：本项目 HTTP API 无对外兼容性承诺（见 [Compatibility](../design/compatibility.md)），前后端同步更新即可。

```mermaid
flowchart LR
    P["pending"]
    I["awaiting_guest / invited"]
    K["awaiting_guest / claimed"]
    R["running"]
    E["exited (只读保留)"]
    C["closed"]

    P -->|"node 终端: pty.open 成功"| R
    P -->|"guest 终端: 审批通过, 签发邀请"| I
    P -->|"审批/授权拒绝或失败"| C
    I -->|"握手消费 secret"| K
    I -->|"邀请超时 / 手动关闭"| C
    K -->|"guest.accept"| R
    K -->|"guest.decline / 确认超时 / 手动关闭"| C
    R -->|"pty.exited"| E
    R -->|"控制连接断开超过宽限 / 手动关闭 / idle"| C
    E -->|"保留期结束"| C
```

### 4.2 计时器

每个阶段只有一个生命周期计时器：

| 阶段 | 计时器 | 起点 | 到期关闭原因 | 连接断开时 |
|---|---|---|---|---|
| `invited` | `pty.guest_invite_timeout`（设置项，默认 10 分钟） | 签发或重新签发 | `guest_expired` | 不适用 |
| `claimed` | 确认超时（常量 5 分钟） | 认领时刻，不重置 | `guest_aborted` | **不关闭**；`crhu` 以同一密钥重连后继续确认流程 |
| `running` | `pty.guest_disconnect_grace`（设置项，默认 5 分钟） | **控制连接**断开 | `guest_lost` | 控制连接重新握手成功即取消 |
| `running` | idle（§4.4） | 进入 `running` 后 | `idle` | — |

- **只有显式拒绝或超时才会关闭终端**；网络抖动、笔记本休眠、确认提示耗时都不会直接关闭。
- **Guest 是否在场只由控制连接决定。** 数据连接 `/guest/pty` 的断开与重连完全沿用节点终端语义（`ptyhost` 退避重连、偏移量续传），不驱动任何计时器；控制连接在线而数据连接暂缺时视为"在场、输出暂缓"。

### 4.3 关闭原因

新增 `TerminalCloseReason`：

| 原因 | 含义 |
|---|---|
| `guest_expired` | `invited` 阶段超过邀请有效期 |
| `guest_declined` | 收到 `guest.decline`（`user_declined` / `spawn_failed` / `no_tty`，具体原因记入审计） |
| `guest_aborted` | `claimed` 阶段超过确认超时 |
| `guest_lost` | `running` 阶段控制连接断开超过宽限期 |

`awaiting_guest` 期间关闭的终端**不进入 5 分钟保留期**。

### 4.4 Idle

- Guest 终端的 idle 计时从**进入 `running`** 起算（进入时显式将 `idleSince` 置为 `null`）；`awaiting_guest` 期间由 §4.2 的计时器管理。
- 活跃来源与节点终端完全一致：WebUI viewer、`pty_watch`、创建或关联的 session 非 idle。数据连接上的流量**不计**为活跃，否则持续输出的程序会使终端永不回收。
- `pty_open(guest: true)` 与所有 Agent 打开的终端一样**必须**传 `idle_timeout`；工具说明与返回文本写明"从 crhu 接入时开始计时"。
- WebUI 创建的 guest 终端与现状一致：`idleTimeoutMs = null`，不参与 idle。
- 被 idle 回收时 `crhu` 收到 `pty.close(reason: idle)`，本地打印原因后按 §4.5 收尾。
- **预留**：未来支持本地交互查看时，新增 optional 事件 `guest.activity`（client → crhs，节流）作为 idle 活跃来源。

### 4.5 `crhu` 本地进程收尾

子进程在新会话中启动（`setsid` 并取得 PTY 作为控制终端），进程组即会话。所有结束路径调用同一个 `terminate(reason)`，语义与 `crha` 关闭终端一致（[Terminals](../design/pty.md)）：

1. 向进程组发送 `SIGHUP`，宽限期（与 `crha` 相同常量）后 `SIGKILL`，并 `wait`。
2. 在有界时间内（10 秒）经数据连接送完剩余输出与 `[end]`；控制连接在线时发送 `pty.exited`。
3. 打印原因并以约定退出码退出。

| 触发 | 退出码 |
|---|---|
| 子进程自行退出 | 子进程退出码（被信号终止时为 128+n） |
| 收到 `pty.close`（manual / idle / disabled 等） | 0，并打印原因 |
| 本地 `Ctrl+C` / `SIGTERM`（`crhu` 自身收到） | 130 / 143 |
| 握手终局结果（如 `unknown_guest`） | 3 |
| 重连持续失败超过 `disconnect_grace_ms` 加少量余量 | 3 |
| 本地确认拒绝 / 无 TTY | 1 / 2（不启动进程，仅发送 `guest.decline`） |
| 进程启动失败 | 1（发送 `guest.decline(spawn_failed)`） |

**`crhu` 自身崩溃**：PTY master 关闭后，内核向会话首进程及前台进程组发送 `SIGHUP`；Linux 上额外设置 `Pdeathsig = SIGHUP` 作为补充。忽略 `SIGHUP` 的程序（如 `nohup`）可能存活，作为已知限制写入文档。跨平台预留：macOS 采用相同 PTY 语义；Windows 使用 ConPTY 配合 Job Object kill-on-close。

### 4.6 认领、确认与启动时序

```text
握手消费 secret ─▶ claimed ─▶ 打印可核验信息并等待确认
  拒绝 / Ctrl+C       ─▶ guest.decline(user_declined) ─▶ 退出 (1)
  无 TTY 且无 --yes   ─▶ guest.decline(no_tty)        ─▶ 退出 (2)
  确认 ─▶ spawn
    失败 ─▶ guest.decline(spawn_failed) ─▶ 退出 (1)
    成功 ─▶ 发送 guest.accept 命令并等待响应 ─▶ 收到响应后拨号 /guest/pty
           子进程快速退出: ptyhost 持续缓冲 ─▶ 数据连接建立后送完输出与 [end] ─▶ pty.exited
           ─▶ 等待 pty.close 或短超时 ─▶ 退出
```

- `crhs` 收到 `guest.accept`：校验 `target_id`，终端切为 `running`，记录 `pty.guest_joined` 审计事件。
- `running` 状态下收到 `pty.exited` 而数据连接尚未建立是合法的，尾包随后补送或超时放弃。
- 确认提示中只展示可本地核验的信息：`crhs` 地址与公钥指纹、传输是否 TLS、`pty_id`、初始尺寸、本地命令、当前用户与工作目录、风险提示；**不展示**服务端自报的用户名、会话标题等不可信文本。

---

## 5. 服务端架构改动（`crhs`）

### 5.1 类型隔离与 `TerminalHost` 抽象

1. **Branded ID**：引入 `NodeId` 与 `GuestId`，编译期禁止混用。
2. **`Terminal.host` 替换 `Terminal.nodeId`**：
   ```ts
   export type TerminalHost =
     | { kind: "node"; nodeId: NodeId; nodeName: string | null }
     | {
         kind: "guest";
         guestId: GuestId;
         phase: "invited" | "claimed" | "joined";
         inviteExpiresAt: number;
         /** 认领时刻 + 确认超时；invited 阶段为 null。 */
         claimDeadline: number | null;
         /** 控制连接是否在线。 */
         connected: boolean;
         /** 认领后记录，不可信展示元数据。 */
         hostname: string | null;
         clientAddress: string | null;
         crhuVersion: string | null;
       };
   ```
   不保存邀请链接或 secret（§5.5）。
3. **宿主适配器**：`TerminalService` 通过适配器下发 `resize` / `close`，不再假设 `terminalNodeLink(nodeId)`：
   - 节点适配器：沿用 `linkRequest`。
   - Guest 适配器：控制连接在线时发送 `pty.close` / `pty.resize`；`close` 之后**无条件**注销邀请 hash 与密钥绑定，并断开 guest 控制/数据连接。
   - `checkNodeAccess` / `revalidateNodeAccess`、按节点数量上限、`onPtyList`、`onNodeRemoved`、`nodeRevoked`、`onTrustSummary` 仅处理 `host.kind === "node"`。
4. **`GuestServer` 与 `GuestHub`**：独立于 `AgentServer` 与 `ClusterCore.links`，负责 `/guest` 与 `/guest/pty` 握手、邀请表（`SHA-256(secret) → terminalId`）、会话表（`remoteStaticKey → guestId`）、计时器、限流，并通过 `GuestTerminalSink` 回调通知 `TerminalService`。
5. **Go 传输层**：见 §6.1。

### 5.2 规则与审批

**新增规则方法**（加入 `METHODS` / `RuleMethodSchema`，沿用 `ext.*` 这类无 node 方法的先例）：

| 方法 | 含义 | target | node | privileged |
|---|---|---|---|---|
| `guest.pty.create` | 签发 guest 终端邀请 | 无（`""`） | 无 | 恒 `false` |
| `guest.pty.io` | 向已接入的 guest 终端写入或调整尺寸 | 无（`""`） | 无 | 恒 `false` |

匹配语义：

- **带 `nodes` 的规则绝不匹配 guest**：guest 操作不带 `node`，由现有 `nodeMatches` 保证。
- **`method: pty.create` / `pty.io` 的规则绝不匹配 guest**：方法不同。节点默认 shell 的 `exact: ""` 不会误伤 guest。
- **不带 `method` 的全局规则匹配 guest**：与其匹配 `ext.*` 的语义一致（如 Yolo 的 `default: allow`）。
- **Guest 专属规则**：`{ action, method: "guest.pty.create" | "guest.pty.io" }`。
- `targetMatches` 将"`pty.io` 不接受 exact/prefix"推广为"所有无 target 方法（`pty.io`、`guest.pty.*`）不接受 exact/prefix"。
- **写入校验**：`guest.pty.*` 规则若带 `nodes`、`exact`、`prefix` 或 `privileged: true`，返回 400（这些组合永不生效，不应让用户误以为已配置）。

**预设**：

- `ask` / `auto_review` 内置 `{ action: "allow", method: "guest.pty.create" }`：签发邀请本身无副作用，真正的同意发生在 `crhu` 本地确认；配额由 §5.6 约束。
- `guest.pty.io` 落入预设默认的 `require-approval`，Auto Review 照常获取服务端无头模拟器屏幕作为上下文。
- Yolo 全部放行。

**审批请求与展示**统一使用 host 判别联合：

```ts
type ApprovalHost =
  | { kind: "node"; nodeId: NodeId; nodeName: string | null }
  | { kind: "guest"; guestId: GuestId; hostname: string | null /* 不可信 */ };
```

| 位置 | 改动 |
|---|---|
| `RuleApprovalRequest`（`server/src/terminals/approval.ts`） | `method` 扩为 4 个；`nodeId` → `host` |
| `alwaysAllowCandidates` | guest 生成 `{ allow, method: "guest.pty.io" }`（或 `guest.pty.create`），不带 `nodes` / `privileged` / `exact` |
| `requireIoDecision`（`server/src/terminals/tools.ts`） | 按 `host.kind` 构造 Operation；guest 为 `{ method: "guest.pty.io", target: "", privileged: false }` |
| `PtyApprovalItemSchema`（`packages/api/src/schemas/pty.ts`） | `nodeId` / `nodeName` → `host` |
| `approvalRequestForPty*`（`server/src/approvals/request.ts`） | guest 不查节点名，展示"Guest 终端 + 不可信 hostname" |
| Auto Review 上下文 | 携带 `host.kind`；guest 的 hostname 与 title 标注不可信 |
| 审批页、聊天卡片 | 按 `host.kind` 渲染，guest 不显示节点链接 |

### 5.3 Agent 工具行为

- **`pty_open`**：
  - 两种目标：指定 `node`（节点终端）或 `guest: true`（guest 终端，与 `node` 互斥）。
  - `guest: true` 时传入 `argv` 或 `privileged: true` 直接参数校验报错；`idle_timeout` 仍必填（从接入起算）。
  - 规则判定 `guest.pty.create` 后**立即返回** `pty_id`、`state: "awaiting_guest"`、邀请链接、过期时间与 idle 说明，引导模型结束本轮并把链接交给用户。邀请链接只在此结果中出现一次。
- **`pty_list`**：结果中 `node` 字段替换为 `host: { kind, node?, hostname?, hostname_untrusted: true }`，并包含 guest 阶段。
- **`pty_read` / `pty_scan_style` / `pty_watch` / `pty_write` / `pty_resize`**：终端处于 `awaiting_guest` 时全部拒绝，错误码 `guest_not_joined`；错误信息说明当前阶段与过期时间，并提示"链接见 pty_open 的结果；如已丢失，请用户在 WebUI 重新签发，或 pty_close 后重新 pty_open"。**错误信息不包含链接。**
- **`pty_close`**：允许在 `awaiting_guest` 调用，立即作废邀请并关闭终端。

### 5.4 HTTP API、系统设置、审计与 WebUI

- **HTTP API**（`packages/api/src/schemas/pty.ts`、`server/src/api/terminal-routes.ts`）：
  - `POST /api/ptys` 接受判别联合：节点终端 `{ target?: "node", node, argv?, privileged?, size? }` 与 guest 终端 `{ target: "guest", size? }`。guest 创建的响应中额外返回一次性字段 `inviteUrl` 与 `inviteExpiresAt`。
  - `POST /api/ptys/:id/invite`：**重新签发**，仅限 `invited` 阶段、所属用户或管理员；生成新 secret，旧 secret 立即作废，重置邀请有效期，响应返回新链接。不新增配额占用。
  - `PtyView`：`state` 为 `pending | awaiting_guest | running | exited`；以 `host` 判别联合暴露宿主信息（guest 含 `phase`、`inviteExpiresAt`、`connected`、不可信 `hostname`）；**不包含邀请链接**。
  - `GET /api/ptys/:id/attach`：`checkNodeAccess` 替换为 host 感知的 `checkHostAccess`（节点终端照旧；guest 由 `canSee` 决定，即所属用户、管理员与关联 session）；guest 终端仅在 `running` / `exited` 可附着，`awaiting_guest` 返回 `guest_not_joined`。
- **系统设置**（`server/src/settings/settings.ts`）：
  - `pty.guest_enabled`（boolean，受 `pty.enabled` 总开关制约）
  - `pty.max_guests`（全站未关闭 guest 终端上限）
  - `pty.max_guests_per_user`（每用户未关闭 guest 终端上限）
  - `pty.guest_invite_timeout`（默认 10 分钟）
  - `pty.guest_disconnect_grace`（默认 5 分钟）
  - 确认超时为常量 5 分钟，不设设置项。
- **审计日志**（均不含 secret 或链接）：
  - `pty.opened`：区分 `hostKind: "node" | "guest"`。
  - `pty.guest_invited`：签发与重新签发。
  - `pty.guest_joined`：`guestId`、`clientAddress`、`hostname`（不可信）、`crhuVersion`。
  - `pty.guest_claim_conflict`：已消费的 secret 被再次用于握手（§5.5）。
  - `pty.closed`：覆盖新增的 4 种关闭原因；`guest_declined` 附带具体 reason。
- **WebUI**：
  - 新建终端弹窗增加"Guest（本地 `crhu` 接入）"选项，隐藏节点、命令、提权选项。
  - `awaiting_guest/invited` 渲染邀请面板：过期倒计时、一键复制命令（URL 单引号包裹）、stdin（`-`）替代写法、安全提示。链接保存在页面状态（sessionStorage）中，刷新或换设备后显示"重新签发"按钮。
  - `awaiting_guest/claimed` 显示"已被 `<hostname>`（不可信）认领，等待本地确认"及确认倒计时；出现认领冲突时醒目警告"邀请可能已被他人认领，建议关闭"。
  - 进入 `running` 后自动切换为 `TerminalView`；列表与标签页标注 `Guest`（附不可信 hostname 与在线状态），与受管节点视觉区分。

### 5.5 秘密处理

- `GuestHub` 只保存 `SHA-256(secret) → terminalId`；`Terminal`、`PtyView`、日志、审计、错误响应中均不出现 secret 或完整链接。
- 链接只在创建或重新签发的那一次响应中返回。Agent 的 `pty_open` 结果会随会话历史持久化，这一残余风险由"一次性 + 短有效期 + 认领后绑定临时公钥"约束。
- **认领冲突检测**：已消费的 hash 保留至终端关闭；期间若再次有人以该 secret 握手且 `remoteStaticKey` 与原认领者不同，拒绝并记录 `pty.guest_claim_conflict`，WebUI 醒目提示（同一 `remoteStaticKey` 的重试按幂等重连放行）。这覆盖了 argv 暴露在进程列表中被同机他人抢先认领的场景——合法 `crhu` 会以 `invalid_invite` 失败并提示用户。

### 5.6 公开端点防滥用与资源清理

- **握手前**：复用 `AgentServer` 的握手超时；按 IP 限制并发握手数，按 IP 对失败握手做令牌桶限流，超限以 `rate_limited` 关闭（暂时性）。失败原因对外统一为 `invalid_invite`，不区分不存在/过期/已认领。
- **字段上限**见 §3.4。
- **配额**：`pty.max_guests` 与 `pty.max_guests_per_user` 统计**所有未关闭的 guest 终端**（含 `invited`、`claimed` 与 `exited` 保留期），并同时计入 `pty.max_total` 与 `pty.max_per_session`。
- **清理**：邀请 hash 与密钥绑定归属于终端，在终端关闭路径中统一注销。
  - `sessionDeleted`：与节点终端规则相同。
  - `userRemoved`：以 `user_removed` 关闭该用户全部 guest 终端。
  - `pty.enabled` 或 `pty.guest_enabled` 关闭：以 `disabled` 关闭全部 guest 终端（含 `invited` / `claimed`），`/guest*` 握手返回 `guest_disabled`。
  - `crhs` 重启：内存表清空，`crhu` 重连得到 `unknown_guest` 并按 §4.5 退出。

---

## 6. 客户端架构改动（`crhu` 与共享 Go 包）

### 6.1 传输层拆分

当前 `transport.Dial`（`client/internal/transport/conn.go`）写死了节点 `HandshakeInit`、`OfferedNames()` 与 required 校验。拆为两层：

1. `dialNoise(ctx, url, prologuePrefix, serverPub, identity, payload) → (ws, session, respPayload)`：challenge、Noise IK、major 预检。
2. 其上分别实现 `DialNode`（即现有 `Dial`）与 `DialGuest`，各自持有 profile 名字表与 required 校验。

### 6.2 抽取共享终端宿主组件 `client/internal/ptyhost`

当前终端数据连接 worker、断线退避与偏移量续传逻辑耦合在 `*Agent` 的方法中（[client/internal/agent/pty.go](../../client/internal/agent/pty.go)）。将其抽为独立包 `client/internal/ptyhost`：

- 管理单个或多个 `*pty.Terminal` 的数据连接生命周期（拨号、偏移量握手、输出发送、输入接收、控制连接切换感知、退避重连）。
- 通过小接口抽象拨号器（`DialPTY`）与事件上报（`pty.exited`）。
- `crha` 继续接入 local / forward / native 三种后端；`crhu` 仅使用 local 后端。

### 6.3 `client/internal/pty` 环境构建可注入

当前 `pty.Manager` 默认按 Linux 受管节点习惯读取 `/etc/passwd` 与系统 locale（[client/internal/pty/manager.go](../../client/internal/pty/manager.go)）。调整为可注入环境提供器：

- `crha`：保持现有节点登录 shell 与环境规则不变。
- `crhu`：直接继承当前进程环境（`os.Environ()`）与 `$SHELL`（或用户显式传入的命令），无需 root 或 Linux 特定系统文件，为后续跨平台铺路。

### 6.4 `crhu pty` 命令

更新 `client/internal/crhu/root.go` 描述为 `ClusterRightHand utility`，新增 `pty` 子命令：

```text
crhu pty (<url> | -) [--yes] [--tls-verify=full|none] [--] [command [args...]]
```

- 邀请来源：`<url>` 不可省略；传 `-` 表示从 stdin 读取一行（适合多用户机器避免 argv 暴露在进程列表中，例如 `printf '%s\n' "$url" | crhu pty -`）。

执行流程：

1. 解析邀请（校验 scheme、`key` 长度为 32 字节、secret 长度为 32 字节），推导 `ws(s)://<host><prefix>/guest`。
2. 在内存生成临时 X25519 密钥对，`DialGuest` 完成握手（消费 secret），取得 `GuestTarget("pty", ...)` 与 `disconnect_grace_ms`。
3. 从 `/dev/tty` 提示确认（默认 `[y/N]`，`--yes` 跳过）；无 TTY 且无 `--yes` 时发送 `guest.decline(no_tty)` 并退出。确认期间控制连接断开则以同一密钥退避重连，确认流程继续。
4. 按 §4.6 启动进程、发送 `guest.accept`、建立 `/guest/pty`；运行中打印连接状态与重连提示。
5. 任何结束路径统一经 `terminate` 收尾（§4.5）。

> **未来扩展预留（本地交互查看）**：首版 `crhu` 仅托管进程，不把本地终端作为交互查看端。后续支持时，尺寸权威仍在 `crhs`——`crhu` 捕获本地 `SIGWINCH` 后向 `crhs` 请求调整，由 `crhs` 统一下发 `pty.resize`；本地输入活动经 `guest.activity` 计入 idle。

---

## 7. 安全分析汇总

| 风险 | 缓解措施 |
|---|---|
| 邀请链接在对话历史/聊天渠道泄露 | 32B 高熵 secret 放 URL fragment；默认 10 分钟过期；首次握手原子消费并绑定 `crhu` 内存临时公钥，认领后链接作废；服务端只存 hash，不可回读。 |
| 链接经进程列表/shell history 被同机他人抢先认领 | 提供 `-`（stdin）输入；已消费 hash 保留至终端关闭以检测不同公钥的冲突，审计并在 WebUI 告警；合法 `crhu` 明确报错。 |
| 中间人伪造 `crhs` | 链接内嵌 `crhs` Noise 静态公钥，Noise IK 认证服务端；TLS 默认校验作为外层防护。 |
| 被攻陷的 `crhs` 或恶意 Agent 诱骗 `crhu` 执行任意命令 | 协议不传输 `argv`，guest profile 无 `pty.open`；进程由用户本地指定，启动前本地确认且不展示服务端自报的不可信文本。 |
| Guest 连接越权伪装成受管节点 | 独立路径 `/guest*`、独立 Noise prologue、独立 `GuestServer` 与内存表、独立 profile 协商、TS branded type；规则方法独立，节点规则不匹配 guest。 |
| 规则配置意外放行 guest 或节点终端 | `guest.pty.*` 与 `pty.*` 方法分离；不以空 target 区分；无意义的 guest 规则组合在写入时拒绝。 |
| 公开 `/guest` 端点被滥用 | 按 IP 的并发握手与失败限流；统一失败原因；字段长度上限；全站与每用户配额。 |
| 遗留本地孤儿进程 | 统一 `terminate`（SIGHUP→SIGKILL 进程组）；终局握手结果与重连超时后主动退出；PTY 挂断与 `Pdeathsig` 兜底。 |
| 恶意外来终端通过输出对 Agent 做提示注入 | 交互终端固有风险；`hostname` 与 `title` 标记为不可信；`guest.pty.io` 受会话规则与 Auto Review 约束；`pty.guest_joined` 审计记录接入 IP 与元数据。 |

---

## 8. 实施步骤

1. **规则与审批的 host 化**：新增 `guest.pty.*` 方法、写入校验与 `ask` / `auto_review` 预设规则；`ApprovalHost` 贯穿 `RuleApprovalRequest`、`PtyApprovalItem`、`approvals/request.ts` 与 always-allow；现有测试全绿。
2. **`crhs` 终端核心重构**：`opening` 重命名为 `pending`，新增 `awaiting_guest`；引入 `TerminalHost`、宿主适配器、`checkHostAccess` 与 `NodeId` / `GuestId` branded type；现有节点终端测试全绿。
3. **协议层与 interop**：`PROTOCOL_MINOR` 升至 3；注册表 profile 分层，guest profile（required 集合、`guest.accept` / `guest.decline`）；`GuestHandshakeInit` / `GuestHandshakeResponse` / `GuestTarget` codec 与共享 fixture；`ServedMajor` guest prologue；全链路 `pty_id` UUID 校验。
4. **Go 传输层拆分**：`dialNoise` + `DialNode` / `DialGuest`，名字表按 profile 区分。
5. **`crhs` Guest 服务**：`GuestServer` / `GuestHub`、三段计时器、限流与配额、清理路径、重新签发 API、Agent 工具（`pty_open` / `guest_not_joined`）、API schema、设置项与审计事件；单元与集成测试。
6. **`crhu pty`**：抽取 `ptyhost`、环境可注入、`terminate` 与退出码、重连策略与确认提示；端到端测试（Go `crhu` ↔ Node `crhs`），至少覆盖：快速退出命令（`-- true`）、确认期间断线重连、运行中仅数据连接断开、`crhs` 重启后 `crhu` 终局退出且无孤儿进程、认领冲突检测、无 TTY 拒绝。
7. **WebUI 与文档**：状态重命名、Guest 创建 / 邀请 / 认领 / 运行界面与重新签发、host 感知的审批卡片；正式落地后同步更新 `doc/design/pty.md`、`doc/design/protocol.md` 与 `doc/design/access-control.md`。
