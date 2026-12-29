# Pirten 看板

在 Orca 右侧栏查看 Pirten 质量快照。面板显示通过率、目标线和维持线、判定数量、并发档位、暂停状态、原因统计和最近记录。

## 加载与打开

需要 Orca 1.4.248 或更新版本。Orca worker 必须与在 `127.0.0.1:8765` 监听的 Pirten 服务运行在同一台机器上。

从仓库根目录运行以下命令。首次加载时，CLI 会列出所需的 trusted worker 执行权限和带审批指纹的命令。确认权限后，按 CLI 提示重新加载。

```sh
"${ORCA_CLI_COMMAND:-orca}" plugin dev load "$PWD/plugins/pirten-dashboard" --json
"${ORCA_CLI_COMMAND:-orca}" plugin open local.pirten-dashboard --panel pirten-dashboard --json
```

面板打开时读取一次，之后点击「刷新」即可重新读取。刷新失败时会保留面板内上一次成功的快照。顶部显示快照的获取时间、相对时间和服务端缓存状态。

Worker 只向 `http://127.0.0.1:8765/api/data` 发出普通 GET 请求。发送给面板的数据来自固定的字段清单。插件无需填写凭据，也没有申请 Orca 的存储、密钥或其他附加能力。

## 验证

```sh
"${ORCA_CLI_COMMAND:-orca}" plugin validate plugins/pirten-dashboard --json
"${ORCA_CLI_COMMAND:-orca}" plugin test plugins/pirten-dashboard --json
"${ORCA_CLI_COMMAND:-orca}" plugin check plugins/pirten-dashboard --json
```

在有 Orca 桌面窗口且窗口已隐藏或最小化的环境中，可以用合成数据截图。

```sh
"${ORCA_CLI_COMMAND:-orca}" plugin shot plugins/pirten-dashboard --scenario populated --json
```
