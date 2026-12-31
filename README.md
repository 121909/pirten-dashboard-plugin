# Pirten 看板

Orca 侧栏插件 `121909.pirten-dashboard`。从 0.5.0 起，插件的 Node.js worker 在运行 Orca 的主机上通过 HTTPS 直连 `free.pirten.com`。不需要 Python、独立 Web 页面、监听端口或 hostdzire 后台服务。旧版看板地址与监听设置不再使用。

面板显示质量通过率、目标线、维持线、判定数量、今日消费、并发档位、原因统计和最近 20 条记录。面板只接收 worker 筛选后的展示字段，不接收完整接口响应、登录凭据或撤回凭据。

## 安装和登录

需要 Orca 1.4.248 或更新版本。首次安装请核对代码来源和 `trusted-worker`、`storage:own`、`secrets:own` 权限，再按 CLI 提示批准。已安装的用户只需运行更新命令。

```sh
orca plugin install https://github.com/121909/pirten-dashboard-plugin
orca plugin update 121909.pirten-dashboard
orca plugin open 121909.pirten-dashboard --panel pirten-dashboard
```

1. 在「登录设置」的密码框粘贴 Pirten 的登录 Token 或凭据 JSON，点击「保存 Token」。也可以随时重新展开设置更换凭据。没有凭据时设置会自动展开。
2. 推荐粘贴 JSON：`auth_token` 为登录 Token 字符串，`user_agent` 为登录时对应的 User-Agent 字符串，`refresh_token` 为可选的刷新凭据字符串。兼容旧版 `token`、`userAgent`、`ua`、`rt` 字段及带 Bearer 前缀的登录 Token。仅粘贴 Token 时使用默认 User-Agent；若被拒，请改用与登录环境匹配的 JSON。
3. 以前连接远程看板的用户需在插件内重新配置。旧版自带服务保存在 Orca 中的凭据可继续使用。插件不会从远程服务器读取凭据文件。请勿将登录信息发到聊天、日志或版本库。

插件将这三个字段序列化为 JSON 字符串，使用插件私有键 `pirtenCredentials`。优先写入 Orca 加密 secrets；系统密钥环不可用时沿用普通 storage（不加密），密钥环可用后自动迁移。遇到登录失效（401）时，若有刷新凭据，worker 尝试刷新一次，保存轮换后的凭据并重读；否则提示重新登录。

## 数据与轮询

- `/contribute/quality?limit=20`：读取 `summary`、`standing`、`reason_counts`，将 `recent` 与 `retractable` 中待判定的记录按记录时间去重合并、倒序排列。`/contribute/status` 补充判定和并发数据。
- `/api/v1/usage/dashboard/stats?timezone=Asia%2FShanghai`：按北京时间读取 `today_actual_cost`，缺失或无效时回退到 `today_cost`。消费读取失败显示 `—`，不影响质量数据；限流除外。
- 面板打开时立即读取，可见时默认每 30 秒刷新，开关状态自动保存。worker 合并并发请求并缓存成功快照 20 秒。网络、登录或解析失败后退避 60 秒；保存新凭据后立即重读。
- 任何接口返回 429 或明确限流错误时，本轮请求立即停止。优先使用 `Retry-After`，其次使用上游重置时间，最后回退到下一个北京时间零点（16:00 UTC）。暂停状态跨 worker 重启保留，最近成功快照仅在内存中缓存。暂停期间「刷新」不请求官网，「重试」可提前探测。worker 运行时到点自动探测，成功后恢复轮询；到点探测失败则 60 秒后再试，提前探测失败不会缩短原等待时间。

## 开发与验证

在插件根目录运行。测试只使用模拟接口和假凭据，不依赖线上账号。HTML 面板的渲染和交互由 `plugin test` 覆盖，`plugin check` 仅检查清单等适用项目。

```sh
npm ci
orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .
npx tsc --noEmit -p .
```
