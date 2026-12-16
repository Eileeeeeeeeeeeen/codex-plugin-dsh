# codex-plugin-dsh（DSH 0.2.2 fork）

中文 | [English](README.en.md)

本仓库是 [wingoo/codex-plugin-dsh](https://github.com/wingoo/codex-plugin-dsh) 的 fork，基于上游 `79fe750`。当前版本 `0.1.0-local.6`，适配 DeepSeek Harness `0.2.2-alpha.2`，并重点修复 Codex App Server 路由下的长回合、可见文本和连接恢复问题。

## 本分支包含的改动

### 0.1.0-local.6 提示词回退

- `0.1.0-local.5` 曾将 DSH system prompt 提升为 Codex `baseInstructions`；多次 compaction 后，模型可能把 Codex 原生只读 sandbox 误判成整个 Harness 会话只读。
- `0.1.0-local.6` 恢复 Codex 默认 base prompt；DSH system prompt 仍作为 system-role 消息保留在普通历史中。只有显式 `options.system` 才会覆盖 `baseInstructions`。
- 旧 Codex 线程已经固化的 `baseInstructions` 不会自动改写；验证这次回退需要新开 thread/会话。

### DSH 0.2.2 适配

- 运行时依赖和开发依赖升级到 DSH `0.2.2-alpha.2`，并声明 DSH engine 范围。
- 适配 DSH 0.2.2 的 provider API、类型和工具命名；`mcp__` 前缀映射为 `srv__`。
- 支持通过 `remoteCwd` 指定 App Server 执行环境中的工作目录。

### 输出映射

- `commentary`、`partial_answer`、`final_answer` 都映射为 DSH 可见的 `text` 输出；修复了 `commentary` 被误放进 reasoning/thinking 块，以及 `partial_answer` 触发未知 phase 的问题。

### 长回合、关闭与恢复

- `turnTimeoutMs` 默认 `0`，不再按固定总时长截断正常长回合。
- `idleTimeoutMs` 默认 30 分钟，DSH 工具执行期间暂停；另有 `requestTimeoutMs`（60 秒）和 `settleTimeoutMs`（15 秒）。
- 增加 GuardedOutput 写后保护、关闭竞态处理和 watchdog 测试，避免 App Server 关闭或并发事件导致重复输出、挂起或错误。
- 每个 assistant step 都写入 `replayState` checkpoint；turn 中断或超时后先 interrupt 并等待 terminal，下一回合可从 checkpoint fork 继续。
- 同一动态工具目录后续回合复用 checkpoint；目录变化时重建 thread，并从 DSH 持久消息导入可导入历史。

### 模型目录容错

- 模型目录刷新失败时保留上一次成功目录，并在短时间（60 秒）内退避重试。
- 没有可用目录时，`resolveModel()` 退回已配置的模型信息，而不是直接中断活动 turn。
- 针对远端 Codex 的 `workspace routing discovery timed out` 这类瞬时鉴权/路由超时做了缓存容错。

### 工具隔离

- 关闭 `code_mode_host`、`computer_use`、`browser_use`、shell/unified exec、multi-agent、plugins、apps 和 MCP；App Server 固定使用只读 sandbox 和 `never` approval。
- 实测 Codex `0.177.4` 仍可能暴露 `functions.exec`、`wait`、`request_user_input_async`、`send_message_to_user_async` 和 `clock.sleep` 等编排壳。模型可能用 `exec` 批量调用嵌套的 DSH 动态工具；DSH 仍负责工具执行、权限和日志。不要把 functions namespace 视为已完全移除。
- Codex 原生 imagegen 是有意保留的例外，由 App Server 直接执行。

## 兼容性与验证

- 目标 DSH：`0.2.2-alpha.2`
- 实测 Codex CLI/App Server：`0.177.4`
- 单元测试：44 passed、3 live skipped；TypeScript typecheck 和 build 通过。
- 新增测试覆盖 `prompt-resilience`、`close-race`、`watchdog` 和 DSH 0.2.2 本地适配。
- 真实 App Server 验证覆盖：`commentary`/最终回答显示为 text、DSH Playwright MCP 动态工具调用、turn 正常结束、工具步骤均有 replay state。Codex base prompt 恢复后的提示词选择由单元测试验证，实际新会话仍需复测。

## 已知限制

- 尚未实现 DSH 交互问题桥接，`item/tool/requestUserInput` 会明确失败。
- 其他 DSH provider 产生的 reasoning block 或 assistant 图片无法导入 App Server；工具目录变化而重建 thread 时，同 provider 的历史 reasoning/图片也可能无法无损导入。`allowReasoningLoss: true` 会发出告警并忽略这部分历史，否则要求新建会话。
- `temperature`、`maxTokens`、`stop` 等 App Server 无法兑现的字段会被拒绝，不会被静默忽略。
- 当前 profile 使用 `contextWindow: 922000`，但实际模型窗口以 Codex 运行时报告为准；两者不一致时仍需按具体模型核对。

## 安装

```sh
dsh plugin --profile web add github:Eileeeeeeeeeeeen/codex-plugin-dsh#fork-candidate
```

安装或更新后需要重启 DSH Web 服务。若从 DeepSeek Harness 源码仓库运行，使用 `pnpm dsh plugin --profile web add ...`。

## 上游与许可

- 上游：[wingoo/codex-plugin-dsh](https://github.com/wingoo/codex-plugin-dsh)
- 上游基线：`79fe750`
- 本 fork 分支：`fork-candidate`
- 许可证：MIT
