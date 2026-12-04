# session/delete 根治（测试分支 feat/session-delete）

## 问题
Orca 清除聊天时发 ACP `session/delete`，豆包 CLI 的 entry-cli-router **没有注册该方法**，
回 `-32601 Method not found`。旧 shim（≤0.3.8）直接代答 `{}`，只丢本地 sessionId，
**云端会话与本地 `acp:*` 存储都不清理** → 「Orca 删了聊天，豆包侧还在」。

## 根因定位
- ACP 服务端在 JS 层：`doubao_cli/app/current/resources/js_app/entry-cli-router/main.js`，
  跑在共享 `doubao.exe --type=service`（js-service）里；`acp serve` 子进程只是薄前端，
  经 SID 键控管道连服务。
- 该 bundle 注册了 new/load/list/prompt/set_mode/set_model/set_config_option/cancel，
  **唯独没有 delete**。
- 但 chat api 自带 `deleteConversation(convId)`：先 busy 检查 → 云端删除 → 清本地缓存。
- 本地存储 `dbStorage` 原生只有 get/set（无 delete/keys），故用 `set(key, null)` 作墓碑；
  `read()` 对 `JSON.parse("null")===null` 抛 sessionNotFound，天然兼容。

## 修复（两部分）
1. **CLI JS 补丁** `tools/patch-doubao-cli-session-delete.js`：
   在 `session/prompt` 注册前插入 `.onRequest("session/delete")`：
   校验 sessionId → 读 record（不存在则幂等返回 {}）→ busy 检查 →
   `chat.deleteConversation(record.conversationId)`（云端真删）→ 关闭 live ctx →
   对 `acp:session/choices/compact/questions/profile-command/conversation/failed-conversation`
   写 null 墓碑 → 返回 {}。并在 initialize 能力里加 `delete:{}`。
   用法：`node tools/patch-doubao-cli-session-delete.js <main.js>`（幂等，重复执行会拒绝）。
2. **shim 转发** `shim/shim.c`：`session/delete` 不再代答，改为转发给 CLI（kind=3 入请求表）；
   `handle_child_line` 对未补丁 CLI 的 `-32601` 回退改写 `{}`（兼容旧 CLI，Orca 模型目录探针仍可用）。
   新增 `DOUBAO_ACP_CLI_EXE` 环境变量可指向补丁副本做测试。

## 测试证据（就地补丁 + 还原，未永久部署）
一次性会话 new→prompt 绑定 convId=38458287782111746 → session/delete：
- 返回 `{}`（真 handler，非 -32601）；能力声明含 `delete:{}`。
- 云端：`im_mget_conversation` 查该 convId → 已不可见（真删）。
- 本地：`acp:session`/`acp:choices` 变 `"null"` 墓碑，`acp:conversation` 键移除。
- `session/load` 该 sid → `-32002 sessionNotFound`。
测毕已用备份还原 `current/main.js`（SHA256 与备份一致）并重启服务，生产回到原状。

## 部署注意（merge 阶段再定）
- 真删需要 CLI JS 也被补丁；shim 单独上线只对未补丁 CLI 做 `{}` 回退（等同旧行为）。
- CLI 自更新会覆盖 `app/current`，补丁需随之重打（可由 shim 启动时检测并按需重打，或随插件分发补丁脚本）。
- `mutation-turn/message`、`profile-receipt` 等键无法枚举（dbStorage 无 keys），按 sid 隔离、留作无害垃圾。
