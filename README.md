# Pirten 看板

在 Orca 右侧栏查看 Pirten 质量快照。面板显示通过率、目标线和维持线、判定数量、并发档位、今日消费、暂停状态和会话操作。

## v0.4.22

协调者可先登记派单，看板随后用主账号的录制时间和轮次自动匹配会话。只有看板本机回环访问时才显示“推定关联”短码，Windows 继续只读。登记、查询和匹配规则见[协调者登记与「会话操作」](#协调者登记与会话操作)。独立服务升级时请一并部署新增的 `server/worker_links.py`。

### 助手轮数临近阈值告警

看板在主账号采集到新会话时检查 `assistant_turns`。默认 65（含）至 75（不含）发送 `near_sweet_entry`，首次达到或跨过 75 另发独立的 `sweet_entry`，达到 85 发送 `near_limit`。一次采集从低于 75 直接到达 85 时，先发交接预警，再发达标通知。每种事件只发送一次。阈值可以通过 `DASH_NOTIFY_SWEET_ENTRY_NEAR`、`DASH_NOTIFY_SWEET_ENTRY_THRESHOLD`、`DASH_NOTIFY_LIMIT_NEAR` 和 `DASH_NOTIFY_LIMIT_THRESHOLD` 调整，默认值分别为 65、75、85、100。

服务启动后的首个质量快照只建立告警基线，不会回溯其中已经过阈值的历史行。后续快照只处理活跃会话，判定中的行（`judged_at` 为空或状态为 pending）始终视为活跃，已经判定的行在录制时间距当前不超过窗口时也视为活跃。窗口默认 600 秒，可用 `DASH_NOTIFY_ACTIVE_WINDOW_SECONDS` 或 `DASH_NOTIFY_ACTIVE_WINDOW` 调整，设置为 0 表示只按判定状态判断。基线之后新出现的活跃阈值行，或已有活跃行首次跨过阈值时才会发送告警。

看板运行时从 `DASH_NOTIFY_WEBHOOK_FILE` 指定的文件读取 webhook 地址，默认是 `~/.local/share/pirten-dashboard/notify-webhook.url`。文件须为可读的单行 HTTP(S) 地址，文件缺失、为空或内容无效时静默跳过。告警在后台线程中以 JSON POST 发送，超时不超过 4 秒，失败只记录通用错误，不影响采集和接口响应。

相同主账号、录制时间和阈值只发送一次。已发送事件的 SHA-256 摘要保存在状态目录的 `notify-alerts.json`（可用 `DASH_NOTIFY_STATE_FILE` 覆盖），保留 8 天并使用 0600 权限，重启后仍能抑制重复告警。状态文件不保存 URL、凭据、会话内容或 `action_id`。

若新鲜事件对应的派单尚未形成唯一完整关联，告警会暂留内存并等待当前快照中的唯一关联。关联确认后只发送一次带完整 `worker_ref` 与 `dispatch_id` 的扁平 payload；并发歧义、短码碰撞、关联缺失或事件离开当前快照时不发送。暂留事件不写入状态文件，因此重启不会补发历史告警。

告警示例（敏感地址已省略）

```json
{"kind":"near_sweet_entry","threshold":75,"assistant_turns":66,"user_turns":20,
 "recorded_at":"2027-01-02T12:00:00Z","account_id":"primary",
 "worker_ref":"0123abcdef45","dispatch_id":"ctx_0123abcdef45",
 "message":"助手轮数 66，临近黄金区间 75–100 入口，请尽快收尾"}
```

使用独立看板时请指定版本安装 `121909/pirten-dashboard-plugin@v0.4.22`。另一个分支的 `v0.5.0` 采用直连模式。

面板新增「导入账号」入口，支持粘贴账号 JSON 或上传文件。面板已移除「原因统计」，独立服务已取消网页版看板。升级会保留已保存的看板地址和原有质量、消费、并发区块。默认从 `http://172.19.0.2:8765` 读取 `/api/data`。

插件的「会话操作」按官网 `quality.retractable` 的顺序显示会话，包含判定中和不计入判定条数的记录。可查看双方轮数、采用状态、原因、本步录制时间、结算时间和冷静期截止时间。仅在旧服务缺少该列表时回退到 `recent_all` 或 `recent`。

只有直接从服务本机 `http://127.0.0.1:8765`（或监听 `::1` 时的 `http://[::1]:8765`）访问才能撤回主账号的有效会话。Windows 面板、局域网和转发来源对会话只读。服务未新增登录认证，勿通过反向代理转发回环访问。点击「撤回」后可取消，只有再次点击「确认撤回」才会提交；已通过或判定中的会话撤回会计为未通过，无法恢复。失败或结果不明时请先刷新核对，不自动重试。

会话读取和操作均走 `/api/data`。GET 不触发撤回，POST 只接受服务端生成的短期记录标识及明确确认。服务按主账号、当前列表、冷静期和限流状态复核，撤回私有参数只留在后端内存；两次提交至少相隔 5 秒。独立部署请同时更新根目录 `server.py` 和 `server/` 下的模块，包括 `account_import.py`。

agent2api 网关、路由与限流展示已独立为 `121909/agent2api-dashboard-plugin`；本插件及打包服务不再请求或提供网关接口、路由脚本和排序存储。

## 加载与打开

需要 Orca 1.4.248 或更新版本。首次安装或升级时，Orca 会请求运行 trusted worker、保存看板地址和保存凭据的权限。

本仓库根目录即插件根目录。开发时在仓库根目录运行以下命令，并按 CLI 提示使用审批指纹重新加载。

```sh
"${ORCA_CLI_COMMAND:-orca}" plugin dev load "$PWD/." --json
"${ORCA_CLI_COMMAND:-orca}" plugin open local.pirten-dashboard --panel pirten-dashboard --json
```

## 在 Windows 首次配置本机看板

1. 在运行 Orca worker 的 Windows 主机安装 Python 3.10 或更新版本，并让 `python`、`py -3` 或 `python3` 可以在终端运行。Linux 和 macOS 使用 `python3` 或 `python`。打包的 Python 服务只使用标准库。
2. 打开「Pirten 看板」，将地址改为 `http://127.0.0.1:8765`（默认连接 hostdzire 的 `http://172.19.0.2:8765`）。如需换端口，在「看板地址」中输入新的 HTTP 基础地址，点击「保存地址」。`localhost` 会解析为 IPv4 回环地址。插件默认把打包服务绑定到 `127.0.0.1`，也可以在同一设置区的「本地服务监听地址」中填写合法 IPv4 地址或 `localhost`，点击「保存监听地址」。
3. 面板显示「未配置 Token 或 Token 已失效」时，将登录 Pirten 后复制的 `auth_token`、Bearer Token 或包含 `auth_token`、`userAgent` 和可选 `refresh_token` 的 JSON 粘贴到密码框。点击「保存 Token」后，面板会立即重新读取。若 Token 被拒，请重新从登录的浏览器复制，带上对应的 User-Agent。

插件会先探测已运行的服务。需要时会自动启动打包的 `server/server.py`，默认在配置端口上监听 `127.0.0.1`，并在 worker 停止时回收它。将「本地服务监听地址」改为 `0.0.0.0` 后，服务会监听本机所有 IPv4 网卡，可以用本机局域网 IP 加端口访问，例如 `http://192.168.1.20:8765`。非回环监听允许局域网其他设备读取看板，修改 Token 仍要求插件 worker 密钥，外部请求不会获得 worker 凭据。自带服务的凭据优先保存在 Orca 的加密 secrets 中。宿主无法提供加密存储时，凭据存于插件的普通 storage。由你单独运行的本机服务自行管理其凭据。

## 连接远程看板

在「看板地址」中填写已有服务的 HTTP 或 HTTPS 基础地址，例如 `http://hostdzire:8765`。除默认 hostdzire 地址支持导入附加账号外，插件仅读取远程快照。主账号仍须在远程机器上配置。

面板打开时立即读取快照。默认在面板可见时每 30 秒自动刷新，也可点击「刷新」手动读取。通过「自动刷新 (30s)」开关可暂停或恢复自动刷新，设置会保留到下次打开。同一地址刷新失败时，面板会保留上一次成功的快照。

## 独立服务的多账号监控

独立服务仅提供 API。`/`、`/index.html` 和旧静态资源路径均返回 404。插件打包的本机回环服务仍为单账号模式。

### 从 Windows 面板导入

1. 确认已保存默认地址 `http://172.19.0.2:8765`，并且服务和插件均已更新。展开「导入账号」，粘贴一份账号 JSON 或选择一个文件，然后点击「确认导入」。请勿同时填写两项。
2. 文件须为与主账号相同的 UTF-8 `credentials.json`，最大 16 KiB。仅接受单个对象，主登录字段必填，可选字段为续期信息、浏览器标识和 `username`。不接受空值、重复键或其他字段。插件清空输入，不把内容保存到插件设置。
3. 成功后自动刷新。导入只校验格式，不验证登录有效性。每次导入均新建一个编号，最多七个附加账号，不覆盖、不读取原文件进行去重。若结果未知，先刷新核对，避免重复导入。

**仅在可信内网使用。** 独立服务默认监听所有 IPv4 网卡，HTTP 明文传输且没有访问认证。请用防火墙将 8765 限于可信设备，勿对公网开放或经反向代理转发。`POST /api/accounts/import` 仅允许回环和私网直连，拒绝带来源或常用转发标记的请求。能直连的内网客户端也能新增账号并占用名额。插件固定向上述默认地址提交，不跟随重定向。

### 服务端目录与手工配置

1. 使用仓库外的私有状态目录（默认 `~/.local/share/pirten-dashboard`，可用 `DASH_STATE_DIR` 更改）。主账号仍使用该目录的 `credentials.json` 和原先的环境变量。已有单账号配置无需迁移。
2. 每个附加账号使用独立文件 `accounts.d/<编号>/credentials.json`，格式与主账号相同，不继承主账号的环境变量。只配置获授权的账号；私有目录权限设为 `0700`，文件为 `0600`。不要把文件放在插件、工作区或 Git 内。手工增删或更换账号后重启服务。面板导入即时生效。启动时按目录名排序，最多读取七个附加账号。
3. 可在各文件中提供可选的 `username`。未配置时，服务先读状态中的用户名，再按需读取当前账号的个人资料。若官网只返回邮箱登录名，仅使用 `@` 之前的部分；没有登录名时显示占位符。服务只返回用户名的前三个 Unicode 字符，三个字符以内再隐藏末位，单字名称不显示。插件再次截断并转义前缀。

`GET /api/data` 保留主账号顶层展示字段，`accounts` 按主账号优先排列。每项保留原摘要，新增稳定的 `account_id` 和经过字段筛选的质量、状态、账号档位与额度提示。面板按顺序展示各账号的轮询状态、质量统计、今日消费、并发和会话操作。附加账号始终只读，每个最多展示 20 条会话。主账号保留完整的会话操作列表。仅主账号顶层可获得本机回环的撤回标识。连接旧版服务时，附加账号仍显示摘要。

各账号分别缓存、刷新和持久化暂停时间；某账号限流不会暂停其他账号。慢请求在后台继续，下次读取复用结果。请只让受信客户端访问服务。

## 429 与限流保护

独立服务收到 HTTP 429 或临时限流信号时会结束本轮采集，并安排自动重试。优先使用有效的 `Retry-After`（秒数或 HTTP 日期），其次使用上游重置时间。两者都不可用时等待 60 秒。重复限流会重新计算下次重试时间。只有非 429 且明确表示额度耗尽的错误在没有提示时才等到北京时间零点。升级时，旧版无法区分原因的零点等待会缩短到最多 60 秒。

等待期间，`GET /api/data` 和 `GET /api/data?refresh=1` 返回最近成功的内存快照（如有）。`polling.state=paused` 表示正在等待重试，`reason=rate_limited` 保持兼容。`resume_at` 为下次重试的 Unix 秒时间戳，`resume_source` 分别为 `retry_after`、`upstream_reset`、`retry_backoff` 或明确额度耗尽时的 `beijing_midnight`。即使没有快照也提供这些字段。插件按本地时区显示重试时间。

独立服务即使面板关闭也会按时重试。到点遇到其他故障时仍间隔 60 秒再试。成功后恢复 `active` 和原有刷新周期。独立服务保留 `POST /api/data` 的 `{"action":"retry"}` 主账号手动探测入口。插件的“刷新”只读取 `/api/data`，不会提前探测。

独立服务默认将凭据和暂停时间保存在 `~/.local/share/pirten-dashboard`，可用 `DASH_STATE_DIR` 覆盖。暂停时间可跨服务重启，内存快照则会在重启时清空。
`GET /api/health` 可查看服务和暂停状态，不会请求上游。现有 Orca 插件仍可读取 `/api/data`。

## 验证

```sh
npm ci
"${ORCA_CLI_COMMAND:-orca}" plugin types .
"${ORCA_CLI_COMMAND:-orca}" plugin validate . --json
"${ORCA_CLI_COMMAND:-orca}" plugin test . --json
"${ORCA_CLI_COMMAND:-orca}" plugin check . --json
npx tsc --noEmit -p .
python3 -m unittest discover -s server
```

测试包含一次真实的本机 Python 进程启动与清理，需要 Python 3.10 或更新版本。

插件采用 HTML 面板。`plugin check` 不渲染 HTML 面板；`plugin test` 通过模拟宿主和 DOM
验证交互。可在已安装插件的 Orca 桌面环境截图检查实际布局，截图可能包含看板数据，请勿公开分享。

```sh
"${ORCA_CLI_COMMAND:-orca}" plugin shot 121909.pirten-dashboard --panel pirten-dashboard --json
```

## 协调者登记与「会话操作」

协调者与看板应在同一台机器上，连接同一个主账号看板进程。使用实际监听端口，默认地址为 `127.0.0.1:8765`。两个 Python 入口都支持下面两个 POST 路径。只接受直接通过回环发来的 `application/json`，请求体为不超过 512 字节的 ASCII JSON 对象，使用单个明确的长度。不经过代理或浏览器，不附加来源信息、对话、账户数据或访问凭据。沿用看板的本机判断，Windows 不开放。

1. 投递前取本机 Unix 毫秒时间。确认派单已接受、拿到 worker 和本次派单 ID 后立即调用 `POST /api/worker-links/register`。首次登记时，投递时间必须在过去 120 秒内，不能晚于看板时间。无需先读取看板或等待网站行出现。
2. 看板在日常采集主账号的 `quality.retractable` 时自动复核。登记与查询都只访问进程内存，不触发刷新或上游写操作。采集先到也可以匹配。
3. 需要核对时调用 `POST /api/worker-links/lookup`，只传 `worker_id`。响应的 `links` 数组包含该 worker 各次登记的最新结果。空数组表示没有留存的登记，不能据此判断任务结果。

当一个登记的时间窗内有多个会话行时，时间推断会保持 `pending`，不会把最近一行当作猜测结果。协调者若能从本次 worker 的会话记录确认看板行，可在看板已采集该行后调用 `POST /api/worker-links/bind` 显式绑定。请求包含 `worker_id`、已登记的 `dispatch_id`、目标行的 `recorded_at_ms`，也可同时提供 `user_turns` 与 `assistant_turns`。服务要求时间戳和轮次在当前采集证据中唯一，重复绑定幂等，更换目标、目标不存在或目标重复返回 409。绑定成功后 `lookup` 返回 `status: "inferred"`、`basis: "explicit_binding"`，并且主账号的会话操作行带有相同的 `worker_ref`。绑定会保留该证据，避免并发登记再次占用同一行。

| 登记字段 | 格式与用途 |
| --- | --- |
| `worker_id` | 必填，`orca_session_id:` 加小写、带连字符的 UUID |
| `dispatch_id` | 必填，`ctx_` 加 12 位小写十六进制字符。一次投递一个 ID，续派使用新的 ID |
| `dispatched_at_ms` | 必填，投递前取得的整数毫秒时间。重试必须保留原值 |
| `user_turns`、`assistant_turns` | 可选，成对提供，均为 1 到 100000 的整数。只在有与网站相同口径的独立计数时填写 |

登记成功返回当前结果。相同派单可原样重试，也可用相同的三个必填字段补交一次双方轮次。更换 worker、时间或已提供的轮次返回 409。字段不合法、重复、过期或包含额外内容返回 400，非本机请求返回 403，媒体类型不符返回 415，容量已满返回 429。

每项结果包含随机短码 `ref`、`dispatched_at_ms`、`status` 和 `basis`。本机主账号的「会话操作」用“推定关联 · 短码”标注对应行，界面不显示 worker ID 或派单 ID。短码只用于核对，不能执行会话操作。

- `inferred` 表示投递后 30 分钟内，录制时间及双方正整数轮次完整，且登记和候选行双向唯一。结果附带 `recorded_at_ms`、`user_turns`、`assistant_turns`。`time_window` 仅按时间窗筛选，`time_and_turns` 还要求两侧计数与登记一致。显式绑定成功时 `basis` 为 `explicit_binding`。时间推断属于推定，没有共同的会话标识可供确证。
- `pending` 表示待核验。`no_candidate` 表示暂无满足时间和已知计数的行，`missing_turns` 表示缺轮次，`ambiguous` 表示存在多候选、重复行或并发竞争，`incomplete_history` 表示留存或容量限制使证据不足。后续采集、补交轮次和并发登记都可能改变结果，已有推定也可能退回待核验。不要把这些状态当作派单成功、网站判定或终态验收的依据。

登记、绑定和匹配所需的最小证据会落盘到 `${DASH_STATE_DIR:-~/.local/share/pirten-dashboard}/worker-links.json`。看板创建数据目录时使用 0700，状态文件使用 0600，写入采用同目录临时文件、`fsync` 和原子替换。文件只包含 worker/dispatch 标识、短码、时间、轮次和匹配状态，不含凭据、token、`action_id` 或网站敏感内容，也不会上传。启动时格式损坏或版本不兼容会保留原文件，首次成功写入时另存为同目录的 `worker-links.json.corrupt`，记录并从空状态运行，不会使服务崩溃。

未登记的录制证据仍只缓存 120 秒。每个主账号进程最多保留 256 次登记和 512 项时间与轮次证据，登记从投递起存活 6 小时，每次访问和采集清理过期项并同步文件。重启会保留未过期登记和绑定，切换主账号或已建立的会话操作状态失效清空时会同时清空映射。回环限制不区分同机进程，请只在可信本机使用。
