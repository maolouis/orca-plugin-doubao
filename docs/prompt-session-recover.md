# prompt 会话自动恢复（测试分支 feat/prompt-session-recover）

## 问题
豆包共享服务（`doubao.exe --type=service`）会偶发断开重启（CLI 自更新 / 生命周期抖动，
`err.log` 刷「运行时与共享服务断开连接」）。服务内存里的活跃会话随之丢失，bot 框架接着发
`session/prompt` 就撞 `-32002 Resource not found`（sessionNotFound）——尽管本地
`acp:session:<sid>` 记录仍在。maltese-qa 曾连续 id5/6/7 报错。服务进程并无崩溃（无 WER）。

## 修复（桥接侧透明恢复）
`shim/shim.c`：
- 捕获 `gCwd`（来自 `session/new` / `session/load`）与最近一条 prompt（`gLastPromptLine`/`gLastPromptId`）。
- `handle_child_line` 收到某 prompt 的 `-32002` 且本地有 cwd 时：
  1. 暂存原 prompt，向 CLI 发内部 `session/load`（id `9960001`）重建活跃会话；
  2. load 成功后用内部 id `9960002` 重发原 prompt；
  3. 重试回包把 id 改回 Orca 原始 id 再转发，`session/update` 流照常透传。
  load 失败则把原 `-32002` 透传给 Orca（优雅降级）。全程对 Orca 透明，bot 不再看到 Resource not found。
- 关键坑：`json_string` 取的是**已 JSON 转义**的原始 wire 内容（路径含 `\\`），构造 load 时
  须原样填入，不能再 `json_escape`，否则 cwd 变双反斜杠触发「different working directory」。

## 验证
复现：建会话→prompt 成功→杀共享服务→再 prompt。
- 修复前：prompt#2 = `-32002`。
- 修复后：`RECOVER prompt sessionNotFound → reloading → retrying → retry reply -> Orca`，
  prompt#2 = `end_turn`，**RECOVERED OK**。

## 范围说明
覆盖主回归（prompt 撞服务重启丢会话）。个别 `session/load` 续一个 CLI 本地无记录的旧 id
仍会 not found，那是「续不存在的会话」，应由 Orca 起新会话，不在本恢复范围。
