/** External DSH plugin that registers local Codex App Server as a native model provider. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import {
  CODEX_APP_SERVER_PROVIDER,
  CodexAppServerAdapter,
  type AdapterConfig,
} from './adapter.ts'

export const name = 'codex-plugin-dsh'
export const inject = ['llm', 'subprocess', 'sessions', 'attachments']

/** Deployment configuration for the local Codex CLI process. */
export interface Config {
  /** Bare command or absolute path resolved in the DSH subprocess execution world. */
  executable?: string
  /** Fixed App Server thread working directory, for remote App Servers; empty uses the DSH session cwd. */
  remoteCwd?: string
  /** Context window advertised to DSH for models without a per-model override. */
  contextWindow?: number
  /** Per-model context-window overrides, keyed by Codex model id. */
  contextWindows?: Record<string, number>
  /** Explicit environment layered over DSH's credential-scrubbed child environment. */
  env?: Record<string, string>
  /** Milliseconds to retain one successful App Server model catalog. */
  modelCacheMs?: number
  /** Milliseconds allowed for login and model discovery. */
  catalogTimeoutMs?: number
  /** Milliseconds allowed for one App Server turn; 0 disables the hard cap. */
  turnTimeoutMs?: number
  /** Milliseconds without App Server progress before aborting; 0 disables it. */
  idleTimeoutMs?: number
  /** Milliseconds allowed for each setup JSON-RPC request. */
  requestTimeoutMs?: number
  /** Milliseconds to wait for a closing App Server turn to become terminal. */
  settleTimeoutMs?: number
  /** Drop same-provider historical reasoning while rebuilding history instead of failing. */
  allowReasoningLoss?: boolean
  /** Grace between managed subprocess termination tiers. */
  disposeGraceMs?: number
  /** Maximum App Server stderr bytes retained for a failure diagnostic. */
  stderrMaxBytes?: number
  /** Number of models requested per App Server catalog page. */
  modelPageSize?: number
}

export const Config: z<Config> = z.object({
  executable: z.string().default('codex'),
  remoteCwd: z.string().default(''),
  contextWindow: z.number().default(922_000),
  contextWindows: z.dict(z.number()).default({}),
  env: z.dict(z.string()).default({}),
  modelCacheMs: z.number().default(300_000),
  catalogTimeoutMs: z.number().default(30_000),
  turnTimeoutMs: z.number().default(0),
  idleTimeoutMs: z.number().default(30 * 60_000),
  requestTimeoutMs: z.number().default(60_000),
  settleTimeoutMs: z.number().default(15_000),
  allowReasoningLoss: z.boolean().default(false),
  disposeGraceMs: z.number().default(3_000),
  stderrMaxBytes: z.number().default(16_384),
  modelPageSize: z.number().default(100),
})

function resolvedConfig(config: Config): AdapterConfig {
  const resolved = config as Required<Config>
  if (resolved.executable.trim().length === 0) throw new Error('codex-plugin-dsh: executable must be non-empty')
  const positive = [
    ['catalogTimeoutMs', resolved.catalogTimeoutMs],
    ['requestTimeoutMs', resolved.requestTimeoutMs],
    ['settleTimeoutMs', resolved.settleTimeoutMs],
    ['disposeGraceMs', resolved.disposeGraceMs],
    ['stderrMaxBytes', resolved.stderrMaxBytes],
  ] as const
  for (const [field, value] of positive) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`codex-plugin-dsh: ${field} must be positive and finite`)
  }
  for (const [field, value] of [
    ['turnTimeoutMs', resolved.turnTimeoutMs],
    ['idleTimeoutMs', resolved.idleTimeoutMs],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`codex-plugin-dsh: ${field} must be non-negative and finite`)
    }
  }
  if (!Number.isFinite(resolved.modelCacheMs) || resolved.modelCacheMs < 0) {
    throw new Error('codex-plugin-dsh: modelCacheMs must be non-negative and finite')
  }
  if (!Number.isSafeInteger(resolved.modelPageSize) || resolved.modelPageSize <= 0) {
    throw new Error('codex-plugin-dsh: modelPageSize must be a positive safe integer')
  }
  if (!Number.isSafeInteger(resolved.contextWindow) || resolved.contextWindow <= 0) {
    throw new Error('codex-plugin-dsh: contextWindow must be a positive safe integer')
  }
  for (const [model, value] of Object.entries(resolved.contextWindows)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`codex-plugin-dsh: contextWindows.${model} must be a positive safe integer`)
    }
  }
  const remoteCwd = resolved.remoteCwd.trim()
  return {
    executable: resolved.executable,
    ...remoteCwd.length === 0 ? {} : { remoteCwd },
    contextWindow: resolved.contextWindow,
    contextWindows: resolved.contextWindows,
    env: resolved.env,
    modelCacheMs: resolved.modelCacheMs,
    catalogTimeoutMs: resolved.catalogTimeoutMs,
    turnTimeoutMs: resolved.turnTimeoutMs,
    idleTimeoutMs: resolved.idleTimeoutMs,
    requestTimeoutMs: resolved.requestTimeoutMs,
    settleTimeoutMs: resolved.settleTimeoutMs,
    allowReasoningLoss: resolved.allowReasoningLoss,
    disposeGraceMs: resolved.disposeGraceMs,
    stderrMaxBytes: resolved.stderrMaxBytes,
    modelPageSize: resolved.modelPageSize,
  }
}

/** Register the adapter inside the existing DSH provider and session lifecycles. */
export function apply(ctx: Context, config: Config): void {
  const adapter = new CodexAppServerAdapter(ctx, resolvedConfig(config))
  ctx.llm.registerAdapter([CODEX_APP_SERVER_PROVIDER], adapter)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') adapter.closeSession(String(session.header.id))
  })
  ctx.effect(() => () => adapter.dispose(), 'codex-plugin-dsh: close active App Server turns')
}

export { CODEX_APP_SERVER_PROVIDER, CodexAppServerAdapter }
