# orca-plugin-doubao

让豆包 CLI 连接上 Orca，使高级模型能指挥低级模型干活。

把 **豆包 CLI 的 ACP 服务** 接进 Orca 的插件：右侧栏状态面板 + 底部状态栏 + 两个命令，负责诊断、安装/修复桥接、回退和看日志。

插件本身不实现 agent 协议，它管理的是这台机器上的桥接：`doubao.exe acp serve` ← `doubao-acp-shim.exe` ← Orca 的 `agentCmdOverrides.kimi`。所以在 Orca 里点 **Kimi** 聊天，实际跑的是豆包（ACP 协议，扣豆包账号额度，不需要 API key）。

## 实机截图

右侧栏面板：CLI 找到、登录已验证、shim 246 KB、Kimi 槽位已指向 shim，整体「已接通」。

![豆包 ACP 面板](docs/shots/panel.png)

底部状态栏显示 `豆包 ✓`：

![状态栏](docs/shots/status-bar.png)

## 安装

```powershell
$orca = "$env:LOCALAPPDATA\Programs\Orca\resources\bin\orca.exe"
& $orca plugin validate .
& $orca plugin install .
# 首次会要 --approve <指纹>，按提示重跑
```

装好后：设置 → 插件 里能看到 **豆包 ACP**；右侧栏有面板；底部状态栏出现 `豆包 ✓`。

## 面板能力

- **豆包 CLI**：原生 exe 是否存在、登录状态（跑 `doubao auth status` 本地校验，30 秒缓存，遇到瞬时 conflict 标为“未知”而不是失败）。
- **ACP 桥接**：shim 是否存在与大小、Orca 的 `agentCmdOverrides.kimi` 是否指向 shim。
- **安装 / 修复桥接**：把插件内置的 `assets/doubao-acp-shim.exe` 复制到 `D:\AppData\doubao-cli\bin\`，备份 Orca 的 `profile-state.db` 后写入 override。重启 Orca 生效。
- **回退**：二次确认后删除 `agentCmdOverrides.kimi`，重启 Orca 恢复原始 Kimi。
- **日志**：`shim.log` 尾部 40 行。

命令面板里还有：

- `豆包 ACP: 检查桥接状态`
- `豆包 ACP: 安装 / 修复桥接`

## 目录与文件

| 用途 | 路径 |
| --- | --- |
| 插件源码（本仓库） | `D:\豆包cache\Orca` · `git@github.com:maolouis/orca-plugin-doubao.git` |
| 内置 shim | `assets\doubao-acp-shim.exe`（C 源码在 `doubao-cli-probe\shim.c`，用 MinGW 编译） |
| 运行时 shim | `D:\AppData\doubao-cli\bin\doubao-acp-shim.exe` |
| shim 日志 | 同目录 `shim.log` / `acp-in.log` / `acp-out.log` |
| Orca 设置库 | `D:\AppData\orca-data\profiles\local-default\profile-state.db` |
| 插件备份 | `D:\AppData\doubao-cli-probe\backup-*`（每次写设置前自动备份 db/wal/shm） |

已安装副本由 Orca 管在 `orca-data\plugins\local.doubao-acp\<hash>`，和本仓库是快照关系；改完源码要重新 `plugin install .` 才生效。

## 已知边界

- Orca 的插件清单只支持 panels / commands / statusBarItems / hooks / mcpServers / settings 等，**没有“注册新 agent”这一类**；`agent.launch` 也只接受内置 agent id。所以豆包仍借用 `kimi` 槽位，面板标题叫“豆包 ACP”，但 Orca 聊天页签显示 Kimi。要真正出现独立的 Doubao agent，得等 Orca 开放 agent provider 贡献类型。
- 状态栏文案在 Orca 重启后回到默认 `豆包`，worker 启动后会刷新成 `豆包 ✓`。
- 改完源码要重新 `plugin install .`（会复用已有批准）；只想热调试用 `orca plugin dev watch .`。

## 开发

```powershell
& $orca plugin validate .          # 清单与文件校验
& $orca plugin dev watch .         # 热加载 + 日志
& $orca plugin shot local.doubao-acp --panel doubao-acp --width 380 --out .orca\shots\panel.png
```

仓库结构：

```
orca-plugin.json      # manifest v2：panels / statusBarItems / commands
src/worker.ts         # trusted-worker：诊断、安装/修复、回退
src/panel.tsx         # 右侧栏面板 UI
src/protocol.ts       # worker ↔ panel 消息类型
assets/               # 内置 doubao-acp-shim.exe
docs/shots/           # README 用的实机截图
```
