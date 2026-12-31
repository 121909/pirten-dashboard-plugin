# Pirten 看板

在 Orca 右侧栏查看 Pirten 质量快照。面板显示通过率、目标线和维持线、判定数量、并发档位、暂停状态、原因统计和最近记录。

## 加载与打开

需要 Orca 1.4.248 或更新版本。首次安装或升级时，Orca 会请求运行 trusted worker、保存看板地址和保存凭据的权限。

本仓库根目录即插件根目录。开发时在仓库根目录运行以下命令，并按 CLI 提示使用审批指纹重新加载。

```sh
"${ORCA_CLI_COMMAND:-orca}" plugin dev load "$PWD/." --json
"${ORCA_CLI_COMMAND:-orca}" plugin open local.pirten-dashboard --panel pirten-dashboard --json
```

## 在 Windows 首次配置本机看板

1. 在运行 Orca worker 的 Windows 主机安装 Python 3.10 或更新版本，并让 `python`、`py -3` 或 `python3` 可以在终端运行。Linux 和 macOS 使用 `python3` 或 `python`。打包的 Python 服务只使用标准库。
2. 打开「Pirten 看板」，保留默认地址 `http://127.0.0.1:8765`。如需换端口，在「看板地址」中输入新的 HTTP 基础地址，点击「保存地址」。`localhost` 会解析为 IPv4 回环地址。插件默认把打包服务绑定到 `127.0.0.1`，也可以在同一设置区的「本地服务监听地址」中填写合法 IPv4 地址或 `localhost`，点击「保存监听地址」。
3. 面板显示「未配置 Token 或 Token 已失效」时，将登录 Pirten 后复制的 `auth_token`、Bearer Token 或包含 `auth_token`、`userAgent` 和可选 `refresh_token` 的 JSON 粘贴到密码框。点击「保存 Token」后，面板会立即重新读取。若 Token 被拒，请重新从登录的浏览器复制，带上对应的 User-Agent。

插件会先探测已运行的服务。需要时会自动启动打包的 `server/server.py`，默认在配置端口上监听 `127.0.0.1`，并在 worker 停止时回收它。将「本地服务监听地址」改为 `0.0.0.0` 后，服务会监听本机所有 IPv4 网卡，可以用本机局域网 IP 加端口访问，例如 `http://192.168.1.20:8765`。非回环监听允许局域网其他设备读取看板，修改 Token 仍要求插件 worker 密钥，外部请求不会获得 worker 凭据。自带服务的凭据优先保存在 Orca 的加密 secrets 中。宿主无法提供加密存储时，凭据存于插件的普通 storage。由你单独运行的本机服务自行管理其凭据。

## 连接远程看板

在「看板地址」中填写已有服务的 HTTP 或 HTTPS 基础地址，例如 `http://hostdzire:8765`。远程地址仅用于读取快照。若面板提示需要 Token，请到远程看板所在机器上配置。

面板打开时立即读取快照。默认在面板可见时每 30 秒自动刷新，也可点击「刷新」手动读取。通过「自动刷新 (30s)」开关可暂停或恢复自动刷新，设置会保留到下次打开。同一地址刷新失败时，面板会保留上一次成功的快照。

## 独立 Web 看板的限流保护

独立服务收到上游 429 或明确的限流错误时会停止本轮刷新。暂停期间，
`GET /api/data` 和 `GET /api/data?refresh=1` 都只返回最近成功的内存快照，并附上 `polling` 状态。
即使暂无快照，响应也会提供 `polling.state`、`reason`、Unix 秒格式的 `resume_at` 和 `resume_source`。

服务优先使用上游的 Retry-After，其次使用上游重置时间。没有可用提示时，下一次探测设在北京时间零点。
即使没有打开网页，服务也会到点探测。再次被限流时会更新恢复时间。到点探测遇到其他故障时会间隔 60 秒再试。
网页上的「重试 / 恢复」使用 `POST /api/polling/retry`（`Content-Type: application/json`），可以提前探测一次。成功后恢复正常刷新。

独立服务默认将凭据和暂停时间保存在 `~/.local/share/pirten-dashboard`，可用 `DASH_STATE_DIR` 覆盖。暂停时间可跨服务重启，内存快照则会在重启时清空。
`GET /api/health` 可查看服务和暂停状态，不会请求上游。现有 Orca 插件仍可读取 `/api/data`。

## 独立 Web 看板的 agent2api 网关状态

在独立服务的状态目录放置一个仅服务进程可读的 `agent2api.key`（权限 `0600`），或设置
`AGENT2API_KEY_FILE` 指向另一个同权限文件。`AGENT2API_KEY` 环境变量优先于文件。
`AGENT2API_URL` 配置管理 API 的基础地址，默认为 `http://10.1.1.1:3065`；非可信网络请启用 HTTPS。
凭据不要写入仓库、网页或日志。官网凭据仍使用独立的 `credentials.json`，更新官网 Token 不影响网关。

`GET /api/gateway` 只读调用网关的 `GET /api/accounts` 和 `GET /api/keys`，Provider 名称缺失时再读取 `GET /api/custom-providers`，同时请求共享 60 秒缓存。
无配置、401/403、网络异常或 429 时，返回暂停原因、最早下次探测时间与可用的旧快照。429 使用网关给出的
等待提示并至少等待 60 秒；其他失败也退避，持续故障的本地退避上限为 15 分钟。刷新按钮不会绕过退避；
没有客户端访问时不主动请求网关。它不影响官网数据或官网的 429 暂停逻辑。

网关区块展示账号限制与近期事件、Provider / 模型映射及匿名 Key 的名单、并发和用量。网关返回的原始 Key、
Key 尾缀、上游凭据与原始错误消息不会公开。和独立看板其他数据一样，能访问看板的客户端都能读取此脱敏快照。
账号按 Provider 分组，可分别折叠。Provider 显示网关设定的名称（优先 `/api/keys` 的 `providers[].label`，
缺失时回落 `/api/custom-providers` 的 `name`，再回落 Provider ID），Provider 名称不打码，过长时省略并在悬停提示显示完整名称。
账号名按 Unicode 字符计数：不足 5 位原样显示，5–11 位展示前 3 位，超过 11 位展示前 6 位，隐藏部分统一为 `***`。
服务在快照中先隐藏姓名并标记 `accountNamesMasked`，两个界面也会处理旧版服务的原始名称。

箭头从模型指向 Provider，再指向账号。灰色细实线表示参与本路由，蓝色流动粗线表示根据限定范围 Key 推断的有请求在途路径。
悬停连线可查看两端和在途依据。蓝线仅在 Key 设置了模型、Provider、账号或路由组名单时按名单推断，
不表示实际命中；未设置任何名单的 Key 有在途时不高亮具体连线，只在图上方给出「在途汇总」提示。
有路由组限制但账号未提供 `routingGroups` 时不高亮该路径。低余额配置不等同于
余额不足，仅明确告警才显示低余额。开启减少动态效果时，蓝线静态高亮。所有状态都来自只读快照，不发送生成请求。

拖动节点或聚焦后按 ↑ ↓ 调整列内顺序；账号限在同一 Provider 内调整，移动 Provider 会带动对应账号组。
顺序仅保存节点标识，独立页用浏览器本地存储，插件用自身存储；点击「恢复默认顺序」清除偏好。

## 验证

```sh
npm ci
"${ORCA_CLI_COMMAND:-orca}" plugin types .
"${ORCA_CLI_COMMAND:-orca}" plugin validate . --json
"${ORCA_CLI_COMMAND:-orca}" plugin test . --json
"${ORCA_CLI_COMMAND:-orca}" plugin check . --json
npx tsc --noEmit -p .
python3 -m unittest discover -s server
node --test server/test_gateway_page.cjs
```

测试包含一次真实的本机 Python 进程启动与清理，需要 Python 3.10 或更新版本。

插件采用 HTML 面板以支持原生 SVG 与指针拖动。`plugin check` 不渲染 HTML 面板；`plugin test` 通过模拟宿主和 DOM
验证交互。可在已安装插件的 Orca 桌面环境截图检查实际布局，截图可能包含看板数据，请勿公开分享。

```sh
"${ORCA_CLI_COMMAND:-orca}" plugin shot 121909.pirten-dashboard --panel pirten-dashboard --json
```
