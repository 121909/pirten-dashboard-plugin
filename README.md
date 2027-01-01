# Pirten 看板

在 Orca 右侧栏查看 Pirten 质量快照。面板显示通过率、目标线和维持线、判定数量、并发档位、暂停状态、原因统计和会话操作。

## v0.4.14

本兼容版本基于 v0.4.13，默认从 `http://172.19.0.2:8765` 读取 `/api/data`，保留已保存的看板地址和原有质量、消费、并发区块。安装时请明确指定 `v0.4.14`，不要用自动选取最高版本的更新方式。此分支不使用 v0.5.0 的官网登录机制。

插件与独立 Web 看板的「会话操作」按官网 `quality.retractable` 的顺序显示会话，包含判定中和不计入判定条数的记录。可查看双方轮数、采用状态、原因、本步录制时间、结算时间和冷静期截止时间。仅在旧服务缺少该列表时回退到 `recent_all` 或 `recent`。

只有直接从服务本机 `http://127.0.0.1:8765`（或监听 `::1` 时的 `http://[::1]:8765`）访问才能撤回主账号的有效会话。Windows 面板、局域网和转发来源只读。服务未新增登录认证，勿通过反向代理转发回环访问。点击「撤回」后可取消，只有再次点击「确认撤回」才会提交；已通过或判定中的会话撤回会计为未通过，无法恢复。失败或结果不明时请先刷新核对，不自动重试。

读取和操作均走 `/api/data`。GET 不触发撤回，POST 只接受服务端生成的短期记录标识及明确确认。服务按主账号、当前列表、冷静期和限流状态复核，撤回私有参数只留在后端内存；两次提交至少相隔 5 秒。独立部署请同时更新 `server/retraction.py` 和 `server/account.py`。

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

在「看板地址」中填写已有服务的 HTTP 或 HTTPS 基础地址，例如 `http://hostdzire:8765`。远程地址仅用于读取快照。若面板提示需要 Token，请到远程看板所在机器上配置。

面板打开时立即读取快照。默认在面板可见时每 30 秒自动刷新，也可点击「刷新」手动读取。通过「自动刷新 (30s)」开关可暂停或恢复自动刷新，设置会保留到下次打开。同一地址刷新失败时，面板会保留上一次成功的快照。

## 独立服务的多账号监控

将根目录的 `server.py` 与其 `server/` 模块一并部署。多账号通过独立服务配置，Windows 仅需保留看板地址，不向插件输入远程账号凭据。打包的本机回环服务仍为单账号模式。

1. 使用仓库外的私有状态目录（默认 `~/.local/share/pirten-dashboard`，可用 `DASH_STATE_DIR` 更改）。主账号仍使用该目录的 `credentials.json` 和原先的环境变量。已有单账号配置无需迁移。
2. 每个附加账号使用独立文件 `accounts.d/<编号>/credentials.json`，格式与主账号相同，不继承主账号的环境变量。只配置获授权的账号；私有目录权限设为 `0700`，文件为 `0600`。不要把文件放在插件、工作区或 Git 内。增删或更换账号后重启服务。启动时按目录名排序，最多读取七个附加账号。
3. 可在各文件中提供可选的 `username`。未配置时，服务先读状态中的用户名，再按需读取当前账号的个人资料。若官网只返回邮箱登录名，仅使用 `@` 之前的部分；没有登录名时显示占位符。服务只返回用户名的前三个 Unicode 字符，三个字符以内再隐藏末位，单字名称不显示。插件再次截断并转义前缀。

`GET /api/data` 保留主账号的顶层字段，增加按主账号优先排列的 `accounts` 摘要。面板顶部区分账号、缓存与轮询状态；附加账号显示通过率、并发和今日消费，主账号沿用下方的完整详情。各账号分别缓存、刷新和持久化暂停时间；某账号限流不会暂停其他账号。慢请求在后台继续，下次读取复用结果。请只让受信客户端访问服务。

## 429 与限流保护

独立服务收到上游 429 或明确的限流错误时会停止本轮刷新。暂停期间，
`GET /api/data` 和 `GET /api/data?refresh=1` 都只返回最近成功的内存快照，并附上 `polling` 状态。
即使暂无快照，响应也会提供 `polling.state`、`reason`、Unix 秒格式的 `resume_at` 和 `resume_source`。插件按本地时区显示下次探测时间和依据；“429 / 限流”也包括上游明确返回的额度耗尽等限流错误，不代表已确认恢复。

服务优先使用上游的 Retry-After，其次使用上游重置时间。没有可用提示时，下一次探测设在北京时间零点。
即使没有打开网页，服务也会到点探测。再次被限流时会更新恢复时间。到点探测遇到其他故障时会间隔 60 秒再试。
网页上的「重试 / 恢复」使用 `POST /api/data`（`action: retry`），可以提前探测一次主账号。成功后恢复正常刷新。插件的「刷新」只读取 `/api/data`，不会提前探测。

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
