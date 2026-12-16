# codex-plugin-dsh (DSH 0.2.2 fork)

[中文](README.md) | English

This repository is a fork of [wingoo/codex-plugin-dsh](https://github.com/wingoo/codex-plugin-dsh), based on upstream `79fe750`. The current version is `0.1.0-local.6`. It adapts the plugin to DeepSeek Harness `0.2.2-alpha.2` and focuses on long-turn stability, visible text handling, and connection recovery for the Codex App Server route.

## Changes in this branch

### 0.1.0-local.6 prompt revert

- `0.1.0-local.5` promoted the DSH system prompt into Codex `baseInstructions`; after repeated compaction, the model could treat Codex's native read-only sandbox as the entire Harness session being read-only.
- `0.1.0-local.6` restores Codex's default base prompt. The DSH system prompt remains in ordinary history as a system-role message. Only an explicit `options.system` overrides `baseInstructions`.
- Existing Codex threads retain their already materialized `baseInstructions`; verifying this revert requires a new thread/Session.

### DSH 0.2.2 compatibility

- Runtime and development dependencies are upgraded to DSH `0.2.2-alpha.2`, with an explicit DSH engine range.
- Provider APIs, types, and tool naming are adapted to DSH 0.2.2; the `mcp__` prefix maps to `srv__`.
- `remoteCwd` can be used to set the working directory inside the App Server execution environment.

### Output mapping

- `commentary`, `partial_answer`, and `final_answer` all map to visible DSH `text` output. This fixes `commentary` being placed in reasoning/thinking blocks and `partial_answer` causing an unknown-phase failure.

### Long turns, shutdown, and recovery

- `turnTimeoutMs` defaults to `0`, so normal long turns are not cut off by a fixed total timeout.
- `idleTimeoutMs` defaults to 30 minutes and pauses while DSH tools execute. `requestTimeoutMs` is 60 seconds and `settleTimeoutMs` is 15 seconds.
- GuardedOutput write-after-end protection, close-race handling, and watchdog tests avoid duplicate output, hangs, and errors caused by App Server shutdown or concurrent events.
- Every assistant step writes a `replayState` checkpoint. After a turn interruption or timeout, the plugin interrupts the App Server turn and waits for it to reach a terminal state; the next turn can fork from the latest checkpoint.
- Later turns with the same dynamic-tool catalog reuse the checkpoint. When the catalog changes, the thread is rebuilt and importable history is reconstructed from durable DSH messages.

### Model catalog resilience

- If a model-catalog refresh fails, the last successful catalog is retained and retried after a 60-second backoff.
- When no catalog is available, `resolveModel()` falls back to configured model metadata instead of failing the active turn.
- This covers transient auth/routing failures such as the remote Codex `workspace routing discovery timed out` error.

### Tool isolation

- `code_mode_host`, `computer_use`, `browser_use`, shell/unified exec, multi-agent, plugins, apps, and MCP are disabled; App Server is fixed to a read-only sandbox and `never` approval.
- In Codex `0.177.4`, the functions namespace can still expose `functions.exec`, `wait`, `request_user_input_async`, `send_message_to_user_async`, and `clock.sleep`. The model may use `exec` to call nested DSH dynamic tools; DSH still owns tool execution, permissions, and logs. Do not assume the functions namespace is completely removed.
- Native Codex image generation is intentionally retained and runs directly in App Server.

## Compatibility and verification

- Target DSH: `0.2.2-alpha.2`
- Tested Codex CLI/App Server: `0.177.4`
- Unit tests: 44 passed, 3 live skipped; TypeScript typecheck and build pass.
- New tests cover `prompt-resilience`, `close-race`, `watchdog`, and local DSH 0.2.2 adaptation.
- Real App Server verification covers visible commentary/final text, DSH Playwright MCP dynamic-tool calls, normal turn completion, and replay state on every assistant step. Prompt selection after restoring the Codex base prompt is covered by unit tests; a real new Session still needs retesting.

## Known limitations

- DSH interactive-question bridging is not implemented; `item/tool/requestUserInput` fails clearly.
- Reasoning blocks or assistant images produced by other DSH providers cannot be imported into App Server. If a thread rebuild is required after a tool-catalog change, prior Codex reasoning or assistant images may also be lost. `allowReasoningLoss: true` warns and ignores that history; otherwise a new Session is required.
- App Server fields that cannot be honored (`temperature`, `maxTokens`, `stop`) are rejected rather than silently ignored.
- The current profile uses `contextWindow: 922000`, but the actual model window is whatever the Codex runtime reports; verify this for each model when the values differ.

## Install

```sh
dsh plugin --profile web add github:Eileeeeeeeeeeeen/codex-plugin-dsh#fork-candidate
```

Restart the DSH Web service after installing or updating. From a DeepSeek Harness source checkout, use `pnpm dsh plugin --profile web add ...`.

## Upstream and license

- Upstream: [wingoo/codex-plugin-dsh](https://github.com/wingoo/codex-plugin-dsh)
- Upstream baseline: `79fe750`
- This fork's branch: `fork-candidate`
- License: MIT
