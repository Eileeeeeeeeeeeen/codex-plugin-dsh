/** Codex App Server implementation of the DeepSeek Harness LLM adapter API. */

import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  ToolCallId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ModelModality,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import {
  CodexAppServerConnection,
  type AppServerConnectionObserver,
  type AppServerNotification,
} from './app-server.ts'
import { prepareCodexHistory, prepareCodexPrompt, type CodexReplayState } from './history.ts'
import { attachmentDataUrl, generatedImageBlock } from './images.ts'
import {
  codexDynamicToolCall,
  codexDynamicToolResult,
  codexDynamicTools,
  codexToolSignature,
  type CodexDynamicToolCall,
  type CodexToolImageUrlResolver,
} from './tools.ts'
import { object, string, thrown } from './validation.ts'

/** Provider route registered in the existing DSH model catalog. */
export const CODEX_APP_SERVER_PROVIDER = 'codex-app-server'

/** Provider instructions that separate DSH dynamic tools from Codex host capabilities. */
export const CODEX_APP_SERVER_DEVELOPER_INSTRUCTIONS = [
  'DeepSeek Harness owns tool selection, permission checks, execution, and durable tool logs.',
  'Use only tools in the dsh dynamic-tool namespace for shell, files, web, code changes, and other actions represented in the DSH tool catalog.',
  'Do not use built-in shell, apply_patch, web search, MCP, app, plugin, multi-agent, or view-image tools.',
  'The dsh skill tool loads only names listed in the DSH <available_skills> catalog included in the conversation; never use it to load Codex host skills or capabilities.',
  'For image creation or editing, use Codex host imagegen and native image generation directly; never call the dsh skill tool with the name imagegen.',
].join(' ')

const WINDOWS_EXECUTABLE_ENV = 'DSH_CODEX_APP_SERVER_EXECUTABLE'

/** Resolved process and timeout configuration owned by the plugin deployment. */
export interface AdapterConfig {
  readonly executable: string
  readonly remoteCwd?: string
  readonly contextWindow: number
  readonly contextWindows: Record<string, number>
  readonly env: Record<string, string>
  readonly modelCacheMs: number
  readonly catalogTimeoutMs: number
  readonly turnTimeoutMs: number
  readonly idleTimeoutMs: number
  readonly requestTimeoutMs: number
  readonly settleTimeoutMs: number
  readonly allowReasoningLoss: boolean
  readonly disposeGraceMs: number
  readonly stderrMaxBytes: number
  readonly modelPageSize: number
}

interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly defaultReasoningEffort?: string
  readonly supportedReasoningEfforts: readonly {
    readonly id: string
    readonly description?: string
  }[]
  readonly inputModalities: readonly ModelModality[]
}

/** Codex assistant-message phase. */
export type CodexMessagePhase = 'commentary' | 'partial_answer' | 'final_answer' | null

/** DSH stream block type for one Codex message. */
export type CodexMessageBlockType = 'text' | 'reasoning'

interface ActiveBlock {
  readonly index: number
  type: CodexMessageBlockType
  phase: CodexMessagePhase
  text: string
  ended: boolean
}

interface PendingDynamicToolCall {
  readonly call: CodexDynamicToolCall
  readonly response: PromiseWithResolvers<unknown>
}

type ActiveTurnEvent =
  | { readonly kind: 'notification'; readonly notification: AppServerNotification }
  | ({ readonly kind: 'dynamic-tool' } & PendingDynamicToolCall)

class ActiveTurnQueue {
  private readonly values: ActiveTurnEvent[] = []
  private readonly waiters: Array<PromiseWithResolvers<ActiveTurnEvent>> = []
  private terminal: Error | undefined

  push(event: ActiveTurnEvent): void {
    if (this.terminal !== undefined) {
      if (event.kind === 'dynamic-tool') event.response.reject(this.terminal)
      return
    }
    const waiter = this.waiters.shift()
    if (waiter === undefined) this.values.push(event)
    else waiter.resolve(event)
  }

  fail(error: Error): void {
    if (this.terminal !== undefined) return
    this.terminal = error
    for (const event of this.values.splice(0)) {
      if (event.kind === 'dynamic-tool') event.response.reject(error)
    }
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }

  async next(signal: AbortSignal): Promise<ActiveTurnEvent> {
    signal.throwIfAborted()
    const value = this.values.shift()
    if (value !== undefined) return value
    if (this.terminal !== undefined) throw this.terminal
    const waiter = Promise.withResolvers<ActiveTurnEvent>()
    this.waiters.push(waiter)
    const onAbort = (): void => { waiter.reject(abortError(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await waiter.promise
    } finally {
      signal.removeEventListener('abort', onAbort)
      const index = this.waiters.indexOf(waiter)
      if (index >= 0) this.waiters.splice(index, 1)
    }
  }
}

interface ActiveCodexTurn {
  readonly sessionId: string
  readonly model: string
  readonly toolSignature: string
  readonly connection: CodexAppServerConnection
  readonly events: ActiveTurnQueue
  readonly signal: AbortSignal
  readonly watchdog: TurnWatchdog
  readonly terminal: TurnTerminal
  readonly threadId: string
  readonly turnId: string
  readonly replayState: CodexReplayState
  readonly resolveImageUrl: CodexToolImageUrlResolver
  readonly onAbort: () => void
  readonly blocks: Map<string, ActiveBlock>
  readonly completedImages: Set<string>
  nextBlockIndex: number
  finalOutput: boolean
  usage?: TokenUsage
  awaiting?: PendingDynamicToolCall
  closing?: Promise<void>
}

/** Process invocation for one resolved Codex executable. */
export interface CodexAppServerInvocation {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/**
 * Build the fixed App Server command without allowing configured text into a Windows command tail.
 * @param executable - Absolute executable path resolved by the DSH subprocess provider.
 * @param env - Explicit child environment from plugin configuration.
 * @param platform - Host platform selecting the Windows batch-shim path.
 * @param commandInterpreter - Resolved Windows command interpreter.
 * @returns Child argv and environment for the managed subprocess.
 */
export function codexAppServerInvocation(
  executable: string,
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
  commandInterpreter = 'cmd.exe',
): CodexAppServerInvocation {
  const extension = extname(executable).toLowerCase()
  if (platform !== 'win32' || (extension !== '.cmd' && extension !== '.bat')) {
    return { argv: [executable, 'app-server', '--stdio'], env }
  }
  return {
    argv: [
      commandInterpreter,
      '/d',
      '/v:off',
      '/s',
      '/c',
      `%${WINDOWS_EXECUTABLE_ENV}%`,
      'app-server',
      '--stdio',
    ],
    env: { ...env, [WINDOWS_EXECUTABLE_ENV]: `"${executable}"` },
  }
}

function combinedSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return parent === undefined ? timeout : AbortSignal.any([parent, timeout])
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(`codex-plugin-dsh: operation aborted: ${String(signal.reason)}`)
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref(): void }).unref()
  }
}

/** A one-shot terminal marker for one App Server turn. */
class TurnTerminal {
  readonly promise: Promise<void>
  private readonly resolvePromise: () => void
  done = false

  constructor() {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.promise = promise
    this.resolvePromise = resolve
  }

  resolve(): void {
    if (this.done) return
    this.done = true
    this.resolvePromise()
  }
}

/** Separate setup, progress, and optional hard-limit signals for one DSH turn. */
export class TurnWatchdog {
  readonly signal: AbortSignal
  private readonly controller = new AbortController()
  private readonly onParentAbort: () => void
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private hardTimer: ReturnType<typeof setTimeout> | undefined
  private paused = false
  private started = false
  private closed = false

  constructor(
    private readonly parent: AbortSignal | undefined,
    private readonly idleTimeoutMs: number,
    hardTimeoutMs: number,
  ) {
    this.signal = this.controller.signal
    this.onParentAbort = () => { this.abort(this.parent?.reason) }
    if (parent !== undefined) {
      if (parent.aborted) this.abort(parent.reason)
      else parent.addEventListener('abort', this.onParentAbort, { once: true })
    }
    if (hardTimeoutMs > 0) {
      this.hardTimer = setTimeout(() => {
        this.abort(new LlmError(
          `codex-plugin-dsh: App Server turn exceeded the hard limit of ${hardTimeoutMs} ms`,
          'TIMEOUT',
        ))
      }, hardTimeoutMs)
      unrefTimer(this.hardTimer)
    }
  }

  startIdle(): void {
    this.started = true
    this.paused = false
    this.touch()
  }

  touch(): void {
    if (this.closed || !this.started || this.paused || this.idleTimeoutMs <= 0) return
    this.clearIdle()
    this.idleTimer = setTimeout(() => {
      this.abort(new LlmError(
        `codex-plugin-dsh: App Server turn made no progress for ${this.idleTimeoutMs} ms`,
        'TIMEOUT',
      ))
    }, this.idleTimeoutMs)
    unrefTimer(this.idleTimer)
  }

  pause(): void {
    this.paused = true
    this.clearIdle()
  }

  resume(): void {
    if (this.closed) return
    this.paused = false
    this.touch()
  }

  abort(reason: unknown): void {
    if (this.closed || this.controller.signal.aborted) return
    this.clearIdle()
    if (this.hardTimer !== undefined) clearTimeout(this.hardTimer)
    this.controller.abort(reason instanceof Error
      ? reason
      : new Error(`codex-plugin-dsh: App Server turn aborted: ${String(reason)}`))
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.clearIdle()
    if (this.hardTimer !== undefined) clearTimeout(this.hardTimer)
    this.parent?.removeEventListener('abort', this.onParentAbort)
  }

  private clearIdle(): void {
    if (this.idleTimer === undefined) return
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }
}

function waitForTerminal(terminal: TurnTerminal, timeoutMs: number): Promise<void> {
  if (terminal.done) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    unrefTimer(timer)
    void terminal.promise.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * Normalize a Codex assistant-message phase.
 *
 * `commentary` and `partial_answer` are assistant text too; only their
 * completion semantics differ. `partial_answer` is emitted by newer providers.
 */
export function codexMessagePhase(value: unknown): CodexMessagePhase {
  if (value === undefined || value === null) return null
  if (value === 'commentary' || value === 'partial_answer' || value === 'final_answer') return value
  throw new Error(`codex-plugin-dsh: App Server returned unknown agent message phase ${JSON.stringify(value)}`)
}

/**
 * Map Codex assistant text to visible DSH text.
 *
 * Codex `commentary` is mid-turn progress narration, not hidden analysis.
 * Keeping it out of DSH reasoning is what lets users see progress updates.
 */
export function codexMessageBlockType(_phase: CodexMessagePhase): CodexMessageBlockType {
  return 'text'
}

function messageText(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return String(value)
  const message = (value as Record<string, unknown>).message
  return typeof message === 'string' ? message : JSON.stringify(value)
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function turnFailure(turn: Record<string, unknown>): Error {
  const error = turn.error
  const detail = error === undefined || error === null ? '' : `: ${messageText(error)}`
  return new LlmError(`Codex App Server turn ended with status ${String(turn.status)}${detail}`, 'CODEX_APP_SERVER')
}

function contextWindowExceeded(turn: Record<string, unknown>): boolean {
  if (turn.status !== 'failed' || turn.error === null || typeof turn.error !== 'object' || Array.isArray(turn.error)) return false
  return (turn.error as Record<string, unknown>).codexErrorInfo === 'contextWindowExceeded'
}

function usageFrom(value: unknown): TokenUsage {
  const tokenUsage = object(value, 'token usage')
  const last = object(tokenUsage.last, 'last-turn token usage')
  const integer = (field: string): number => {
    const count = last[field]
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`codex-plugin-dsh: App Server returned invalid ${field}`)
    }
    return count
  }
  const input = integer('inputTokens')
  const cached = integer('cachedInputTokens')
  return {
    inputTokens: Math.max(0, input - cached),
    outputTokens: integer('outputTokens'),
    cacheReadTokens: cached,
    reasoningTokens: integer('reasoningOutputTokens'),
  }
}

function availableDecisions(params: Record<string, unknown>): ReadonlySet<string> | undefined {
  if (!Array.isArray(params.availableDecisions)) return undefined
  return new Set(params.availableDecisions.filter((value): value is string => typeof value === 'string'))
}

function deniedDecision(params: Record<string, unknown>, cancelled: boolean): 'cancel' | 'decline' {
  const available = availableDecisions(params)
  if (cancelled && (available === undefined || available.has('cancel'))) return 'cancel'
  if (available === undefined || available.has('decline')) return 'decline'
  if (available.has('cancel')) return 'cancel'
  throw new Error('codex-plugin-dsh: App Server offered no fail-closed approval decision')
}

function catalogModel(value: unknown): CatalogModel | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.hidden === true) return undefined
  const efforts = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts.flatMap((item) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return []
        const effort = item as Record<string, unknown>
        if (typeof effort.reasoningEffort !== 'string' || effort.reasoningEffort.length === 0) return []
        return [{
          id: effort.reasoningEffort,
          ...typeof effort.description === 'string' && effort.description.length > 0
            ? { description: effort.description }
            : {},
        }]
      })
    : []
  const inputModalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities.filter((item): item is ModelModality => item === 'text' || item === 'image')
    : ['text'] as const
  return {
    id: raw.id,
    name: typeof raw.displayName === 'string' && raw.displayName.length > 0 ? raw.displayName : raw.id,
    ...typeof raw.description === 'string' && raw.description.length > 0 ? { description: raw.description } : {},
    ...typeof raw.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort.length > 0
      ? { defaultReasoningEffort: raw.defaultReasoningEffort }
      : {},
    supportedReasoningEfforts: efforts,
    inputModalities,
  }
}

/**
 * Build the config that keeps Codex host tools out of the DSH-owned tool loop.
 *
 * `code_mode_host` and `computer_use`/`browser_use` are disabled too. Note
 * that Codex 0.177.4 can still expose its functions.exec/wait/sleep
 * orchestration surface for calling nested DSH dynamic tools even with
 * `code_mode_host: false`; that surface is not an independent shell, and the
 * nested DSH tools still execute through DSH.
 */
export function codexIsolationConfig(current: Record<string, unknown>): Record<string, unknown> {
  const disabledMcpServers = Object.fromEntries(
    Object.keys(recordValue(current.mcp_servers)).map(name => [name, { enabled: false }]),
  )
  const disabledApps = Object.fromEntries(
    Object.keys(recordValue(current.apps))
      .filter(name => name !== '_default')
      .map(name => [name, { enabled: false }]),
  )
  return {
    features: {
      shell_tool: false,
      unified_exec: false,
      code_mode_host: false,
      computer_use: false,
      browser_use: false,
      multi_agent: false,
      plugins: false,
    },
    agents: { enabled: false },
    web_search: 'disabled',
    tools: { view_image: false },
    apps: { _default: { enabled: false }, ...disabledApps },
    mcp_servers: disabledMcpServers,
  }
}

/** Local Codex App Server route with session-aware history, permissions, and process ownership. */
export class CodexAppServerAdapter extends LlmAdapter {
  private cachedModels: { readonly expiresAt: number; readonly models: readonly CatalogModel[] } | undefined
  private pendingModels: Promise<readonly CatalogModel[]> | undefined
  private modelRetryAt = 0
  private readonly activeTurns = new Map<string, ActiveCodexTurn>()
  private readonly closingTurns = new Map<string, Promise<void>>()

  constructor(
    private readonly ctx: Context,
    private readonly config: AdapterConfig,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Codex App Server (local)' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return (await this.models()).map(model => ({
      provider,
      id: model.id,
      name: model.name,
      ...model.description === undefined ? {} : { description: model.description },
      inputModalities: model.inputModalities,
    }))
  }

  override async resolveModel(
    provider: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const contextWindow = this.config.contextWindows[modelId] ?? this.config.contextWindow
    let models: readonly CatalogModel[]
    try {
      models = await this.models(signal)
    } catch (error) {
      if (signal?.aborted === true) throw error
      console.warn(
        `codex-plugin-dsh: model catalog unavailable; using configured metadata for ${JSON.stringify(modelId)}: ${thrown(error).message}`,
      )
      return this.fallbackModelInfo(provider, modelId, contextWindow)
    }
    const model = models.find(candidate => candidate.id === modelId)
    if (model === undefined) return this.fallbackModelInfo(provider, modelId, contextWindow)
    return {
      provider,
      id: model.id,
      name: model.name,
      ...model.description === undefined ? {} : { description: model.description },
      inputModalities: model.inputModalities,
      context: { contextWindow },
      ...model.supportedReasoningEfforts.length === 0
        ? {}
        : {
            reasoning: {
              efforts: model.supportedReasoningEfforts.map(effort => ({
                id: ReasoningEffortId(effort.id),
                name: effort.id,
                ...effort.description === undefined ? {} : { description: effort.description },
              })),
              ...model.defaultReasoningEffort === undefined
                ? {}
                : { defaultEffort: ReasoningEffortId(model.defaultReasoningEffort) },
            },
          },
    }
  }

  private fallbackModelInfo(
    provider: string,
    modelId: string,
    contextWindow: number,
  ): LlmResolvedModelInfo {
    return { provider, id: modelId, name: modelId, inputModalities: ['text'], context: { contextWindow } }
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.provider !== CODEX_APP_SERVER_PROVIDER) {
      throw new Error(`codex-plugin-dsh: unexpected provider ${JSON.stringify(options.provider)}`)
    }
    if (options.sessionId === undefined) {
      throw new Error('codex-plugin-dsh: Codex App Server calls require a live DSH session')
    }
    const unsupported = [
      options.temperature === undefined ? undefined : 'temperature',
      options.maxTokens === undefined ? undefined : 'maxTokens',
      options.stop === undefined ? undefined : 'stop',
    ].filter((value): value is string => value !== undefined)
    if (unsupported.length > 0) {
      throw new Error(`codex-plugin-dsh: App Server does not support DSH request field(s): ${unsupported.join(', ')}`)
    }
    const session = this.ctx.sessions.get(options.sessionId)
    if (session === undefined) {
      throw new Error(`codex-plugin-dsh: session ${JSON.stringify(options.sessionId)} is not live`)
    }
    const cwd = session.header.cwd
    if (cwd === undefined) {
      throw new Error('codex-plugin-dsh: the selected DSH session has no working directory')
    }
    const sessionId = String(options.sessionId)
    const requestedToolSignature = codexToolSignature(options.tools)
    let active = this.activeTurns.get(sessionId)
    if (active === undefined) {
      const closing = this.closingTurns.get(sessionId)
      if (closing !== undefined) await closing.catch(() => {})
      active = await this.startTurn(options, sessionId, cwd)
    } else {
      if (active.model !== options.model) {
        throw new Error('codex-plugin-dsh: the model changed while an App Server dynamic tool call was pending')
      }
      if (active.toolSignature !== requestedToolSignature) {
        throw new Error('codex-plugin-dsh: the DSH tool catalog changed while an App Server dynamic tool call was pending')
      }
      options.signal?.throwIfAborted()
      active.signal.throwIfAborted()
      const pending = active.awaiting
      if (pending === undefined) {
        throw new Error('codex-plugin-dsh: an App Server turn is already active for this DSH session')
      }
      const continuation = await codexDynamicToolResult(
        options.messages,
        pending.call.callId,
        active.resolveImageUrl,
      )
      if (continuation.steerInput.length > 0) {
        await active.connection.request('turn/steer', {
          threadId: active.threadId,
          expectedTurnId: active.turnId,
          input: continuation.steerInput,
        }, active.signal)
      }
      pending.response.resolve(continuation.response)
      delete active.awaiting
      active.watchdog.resume()
      active.blocks.clear()
      active.nextBlockIndex = 0
      active.finalOutput = false
    }
    let keepAlive = false
    try {
      for (;;) {
        const event = await active.events.next(active.signal)
        if (event.kind === 'dynamic-tool') {
          const { call } = event
          if (call.threadId !== active.threadId || call.turnId !== active.turnId) continue
          if (active.awaiting !== undefined) {
            throw new Error('codex-plugin-dsh: App Server issued another dynamic tool call before DSH returned the first result')
          }
          if ([...active.blocks.values()].some(block => !block.ended)) {
            throw new Error('codex-plugin-dsh: App Server requested a dynamic tool with an open agent message')
          }
          const argumentsText = JSON.stringify(call.arguments)
          if (argumentsText === undefined) {
            throw new Error(`codex-plugin-dsh: App Server returned invalid arguments for DSH tool ${JSON.stringify(call.tool)}`)
          }
          const index = active.nextBlockIndex++
          const id = ToolCallId(call.callId)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name: call.tool, argumentsDelta: argumentsText }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.tool, arguments: argumentsText } }
          active.awaiting = event
          active.blocks.clear()
          active.nextBlockIndex = 0
          active.finalOutput = false
          active.watchdog.pause()
          keepAlive = true
          yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: active.replayState } }
          return
        }
        const { method, params } = event.notification
        if (params.threadId !== active.threadId) continue
        const notificationTurnId = method === 'turn/completed'
          ? object(params.turn, 'turn/completed turn').id
          : params.turnId
        if (notificationTurnId !== active.turnId) continue
        if (method === 'item/started') {
          const item = object(params.item, 'started item')
          if (item.type !== 'agentMessage') continue
          const itemId = string(item.id, 'agent message item id')
          if (active.blocks.has(itemId)) continue
          const phase = codexMessagePhase(item.phase)
          const block: ActiveBlock = {
            index: active.nextBlockIndex++,
            type: codexMessageBlockType(phase),
            phase,
            text: '',
            ended: false,
          }
          active.blocks.set(itemId, block)
          yield { type: 'block-start', index: block.index, blockType: block.type }
          continue
        }
        if (method === 'item/agentMessage/delta') {
          const itemId = string(params.itemId, 'agent message delta item id')
          let block = active.blocks.get(itemId)
          if (block === undefined) {
            block = { index: active.nextBlockIndex++, type: 'text', phase: null, text: '', ended: false }
            active.blocks.set(itemId, block)
            yield { type: 'block-start', index: block.index, blockType: block.type }
          }
          if (block.ended) throw new Error('codex-plugin-dsh: App Server emitted a delta after item/completed')
          const delta = typeof params.delta === 'string' ? params.delta : ''
          block.text += delta
          if (block.type === 'reasoning') yield { type: 'reasoning-delta', index: block.index, text: delta }
          else yield { type: 'text-delta', index: block.index, text: delta }
          continue
        }
        if (method === 'item/completed') {
          const item = object(params.item, 'completed item')
          if (item.type === 'imageGeneration') {
            const itemId = string(item.id, 'image generation item id')
            if (active.completedImages.has(itemId)) continue
            active.completedImages.add(itemId)
            const image = await generatedImageBlock(this.ctx.attachments, item)
            if (image === undefined) continue
            const index = active.nextBlockIndex++
            yield { type: 'block-start', index, blockType: 'image' }
            yield { type: 'block-end', index, block: image }
            active.finalOutput = true
            continue
          }
          if (item.type !== 'agentMessage') continue
          const itemId = string(item.id, 'completed agent message item id')
          const phase = codexMessagePhase(item.phase)
          let block = active.blocks.get(itemId)
          if (block === undefined) {
            block = { index: active.nextBlockIndex++, type: codexMessageBlockType(phase), phase, text: '', ended: false }
            active.blocks.set(itemId, block)
            yield { type: 'block-start', index: block.index, blockType: block.type }
          }
          const completedText = typeof item.text === 'string' ? item.text : ''
          if (!completedText.startsWith(block.text)) {
            throw new Error('codex-plugin-dsh: completed agent message did not match its streamed deltas')
          }
          const tail = completedText.slice(block.text.length)
          if (tail.length > 0) {
            if (block.type === 'reasoning') yield { type: 'reasoning-delta', index: block.index, text: tail }
            else yield { type: 'text-delta', index: block.index, text: tail }
            block.text = completedText
          }
          block.ended = true
          if (block.type === 'reasoning') {
            yield { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
          } else {
            yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
            if (block.text.trim().length > 0) active.finalOutput = true
          }
          continue
        }
        if (method === 'thread/tokenUsage/updated') {
          active.usage = usageFrom(params.tokenUsage)
          continue
        }
        if (method === 'error' && params.willRetry !== true) {
          throw new LlmError(messageText(params.error), 'CODEX_APP_SERVER')
        }
        if (method !== 'turn/completed') continue
        const completedTurn = object(params.turn, 'turn/completed turn')
        if (contextWindowExceeded(completedTurn)) {
          if (active.usage !== undefined) yield { type: 'usage', usage: active.usage }
          yield { type: 'finish', reason: { kind: 'max-tokens' }, replayState: { response: active.replayState } }
          return
        }
        if (completedTurn.status !== 'completed') throw turnFailure(completedTurn)
        if ([...active.blocks.values()].some(block => !block.ended)) {
          throw new Error('codex-plugin-dsh: App Server completed with an open agent message')
        }
        if (!active.finalOutput) throw new Error('codex-plugin-dsh: App Server completed without a final answer or image')
        if (active.usage !== undefined) yield { type: 'usage', usage: active.usage }
        yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: active.replayState } }
        return
      }
    } finally {
      if (!keepAlive) await this.closeTurn(active)
    }
  }

  private async startTurn(
    options: GenerateOptions,
    sessionId: string,
    cwd: string,
  ): Promise<ActiveCodexTurn> {
    const watchdog = new TurnWatchdog(options.signal, this.config.idleTimeoutMs, this.config.turnTimeoutMs)
    const events = new ActiveTurnQueue()
    const terminal = new TurnTerminal()
    let threadId: string | undefined
    let turnId: string | undefined
    let connection: CodexAppServerConnection | undefined
    const observer: AppServerConnectionObserver = {
      notification: notification => {
        watchdog.touch()
        events.push({ kind: 'notification', notification })
        if (notification.method === 'turn/completed') terminal.resolve()
      },
      failure: error => {
        events.fail(error)
        terminal.resolve()
      },
    }
    try {
      const imageUrls = new Map<string, Promise<string>>()
      const resolveImageUrl = (attachment: ImageAttachmentRef): Promise<string> => {
        const key = String(attachment.attachmentId)
        const existing = imageUrls.get(key)
        if (existing !== undefined) return existing
        const pending = attachmentDataUrl(this.ctx.attachments, attachment, watchdog.signal)
        imageUrls.set(key, pending)
        return pending
      }
      const prompt = prepareCodexPrompt(options.system, options.messages)
      let history = await prepareCodexHistory(
        prompt.messages,
        CODEX_APP_SERVER_PROVIDER,
        resolveImageUrl,
        false,
        this.config.allowReasoningLoss,
      )
      const toolSignature = codexToolSignature(options.tools)
      if (history.checkpoint !== undefined && history.checkpoint.toolSignature !== toolSignature) {
        history = await prepareCodexHistory(
          prompt.messages,
          CODEX_APP_SERVER_PROVIDER,
          resolveImageUrl,
          true,
          this.config.allowReasoningLoss,
        )
      }
      const availableTools = new Set((options.tools ?? []).map(tool => tool.name))
      const requestSignal = (): AbortSignal => combinedSignal(watchdog.signal, this.config.requestTimeoutMs)
      connection = await this.openConnection(
        cwd,
        requestSignal(),
        (method, params) => {
          if (method !== 'item/tool/call') return this.handleServerRequest(method, params)
          watchdog.touch()
          const response = Promise.withResolvers<unknown>()
          events.push({
            kind: 'dynamic-tool',
            call: codexDynamicToolCall(params, availableTools),
            response,
          })
          return response.promise
        },
        observer,
      )
      await connection.initialize(requestSignal())
      const isolationConfig = await this.isolationConfig(connection, requestSignal())
      let dynamicTools = history.checkpoint?.toolSignature === toolSignature
        ? undefined
        : codexDynamicTools(options.tools)
      let threadResult: Record<string, unknown>
      if (history.checkpoint === undefined) {
        threadResult = await connection.request(
          'thread/start',
          this.threadParams(options, cwd, isolationConfig, prompt.baseInstructions, dynamicTools ?? []),
          requestSignal(),
        )
      } else {
        try {
          threadResult = await connection.request('thread/fork', {
            ...this.threadParams(options, cwd, isolationConfig, prompt.baseInstructions),
            threadId: history.checkpoint.threadId,
            lastTurnId: history.checkpoint.turnId,
          }, requestSignal())
        } catch (error) {
          if (!this.config.allowReasoningLoss) throw error
          console.warn(
            `codex-plugin-dsh: checkpoint restore failed; rebuilding Codex history without same-provider reasoning: ${thrown(error).message}`,
          )
          history = await prepareCodexHistory(
            prompt.messages,
            CODEX_APP_SERVER_PROVIDER,
            resolveImageUrl,
            true,
            true,
          )
          dynamicTools = codexDynamicTools(options.tools)
          threadResult = await connection.request(
            'thread/start',
            this.threadParams(options, cwd, isolationConfig, prompt.baseInstructions, dynamicTools ?? []),
            requestSignal(),
          )
        }
      }
      const thread = object(threadResult.thread, 'thread result')
      threadId = string(thread.id, 'thread id')
      if (history.injectItems.length > 0) {
        await connection.request('thread/inject_items', {
          threadId,
          items: history.injectItems,
        }, requestSignal())
      }
      const turnResult = await connection.request('turn/start', {
        threadId,
        input: history.turnInput,
        model: options.model,
        ...options.reasoningEffort === undefined ? {} : { effort: options.reasoningEffort },
      }, requestSignal())
      const turn = object(turnResult.turn, 'turn/start turn')
      turnId = string(turn.id, 'turn id')
      let active!: ActiveCodexTurn
      active = {
        sessionId,
        model: options.model,
        toolSignature,
        connection,
        events,
        signal: watchdog.signal,
        watchdog,
        terminal,
        threadId,
        turnId,
        replayState: {
          kind: 'codex-app-server',
          version: 1,
          threadId,
          turnId,
          sessionId,
          toolSignature,
        },
        resolveImageUrl,
        onAbort: () => { void this.closeTurn(active) },
        blocks: new Map(),
        completedImages: new Set(),
        nextBlockIndex: 0,
        finalOutput: false,
      }
      watchdog.signal.addEventListener('abort', active.onAbort, { once: true })
      watchdog.startIdle()
      this.activeTurns.set(active.sessionId, active)
      return active
    } catch (error) {
      events.fail(thrown(error))
      terminal.resolve()
      watchdog.dispose()
      await connection?.close()
      throw error
    }
  }

  private async closeTurn(active: ActiveCodexTurn): Promise<void> {
    if (active.closing !== undefined) return active.closing
    const closing = this.finishCloseTurn(active)
    active.closing = closing
    this.closingTurns.set(active.sessionId, closing)
    void closing.then(
      () => { if (this.closingTurns.get(active.sessionId) === closing) this.closingTurns.delete(active.sessionId) },
      () => { if (this.closingTurns.get(active.sessionId) === closing) this.closingTurns.delete(active.sessionId) },
    )
    return closing
  }

  private async finishCloseTurn(active: ActiveCodexTurn): Promise<void> {
    if (this.activeTurns.get(active.sessionId) === active) this.activeTurns.delete(active.sessionId)
    active.signal.removeEventListener('abort', active.onAbort)
    active.watchdog.dispose()
    const failure = active.signal.aborted
      ? abortError(active.signal)
      : new Error('codex-plugin-dsh: App Server turn closed before a pending DSH tool result was returned')
    if (!active.terminal.done) active.connection.interrupt(active.threadId, active.turnId)
    active.awaiting?.response.reject(failure)
    active.events.fail(failure)
    if (!active.terminal.done) await waitForTerminal(active.terminal, this.config.settleTimeoutMs)
    await active.connection.close()
  }

  /** Close an unfinished App Server turn after the owning DSH turn ends. */
  closeSession(sessionId: string): void {
    const active = this.activeTurns.get(sessionId)
    if (active !== undefined) void this.closeTurn(active).catch(() => {})
  }

  /** Dispose every App Server process retained across DSH tool execution. */
  async dispose(): Promise<void> {
    await Promise.all([...this.activeTurns.values()].map(active => this.closeTurn(active)))
  }

  private threadParams(
    options: GenerateOptions,
    cwd: string,
    isolationConfig: Record<string, unknown>,
    baseInstructions: string | undefined,
    dynamicTools?: readonly unknown[],
  ): Record<string, unknown> {
    return {
      cwd: this.config.remoteCwd ?? cwd,
      model: options.model,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: isolationConfig,
      ephemeral: false,
      ...baseInstructions === undefined ? {} : { baseInstructions },
      developerInstructions: CODEX_APP_SERVER_DEVELOPER_INSTRUCTIONS,
      ...dynamicTools === undefined ? {} : { dynamicTools },
    }
  }

  private async isolationConfig(
    connection: CodexAppServerConnection,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const result = await connection.request('config/read', { includeLayers: false }, signal)
    return codexIsolationConfig(recordValue(result.config))
  }

  private async models(parentSignal?: AbortSignal): Promise<readonly CatalogModel[]> {
    const now = Date.now()
    if (this.cachedModels !== undefined) {
      if (this.cachedModels.expiresAt > now) return this.cachedModels.models
      if (this.modelRetryAt > now) return this.cachedModels.models
    }
    if (this.pendingModels !== undefined) return this.pendingModels
    const signal = combinedSignal(parentSignal, this.config.catalogTimeoutMs)
    const pending = this.loadModels(signal)
    this.pendingModels = pending
    try {
      const models = await pending
      this.cachedModels = { expiresAt: Date.now() + this.config.modelCacheMs, models }
      this.modelRetryAt = 0
      return models
    } catch (error) {
      if (parentSignal?.aborted === true) throw error
      if (this.cachedModels !== undefined) {
        // Codex auth/workspace routing can fail transiently. Never turn a
        // catalog refresh failure into a failed DSH step while usable model
        // metadata is still available.
        this.modelRetryAt = Date.now() + Math.min(this.config.modelCacheMs, 60_000)
        console.warn(
          `codex-plugin-dsh: model catalog refresh failed; using stale model catalog: ${thrown(error).message}`,
        )
        return this.cachedModels.models
      }
      throw error
    } finally {
      if (this.pendingModels === pending) this.pendingModels = undefined
    }
  }

  private async loadModels(signal: AbortSignal): Promise<readonly CatalogModel[]> {
    const connection = await this.openConnection(process.cwd(), signal, (method) =>
      Promise.reject(new Error(`codex-plugin-dsh: unexpected App Server request during model discovery: ${method}`)))
    try {
      await connection.initialize(signal)
      const accountResult = await connection.request('account/read', { refreshToken: false }, signal)
      if (accountResult.requiresOpenaiAuth === true && accountResult.account == null) {
        throw new LlmError('Codex login is required; run `codex login` on the DSH host', 'AUTH')
      }
      const models: CatalogModel[] = []
      let cursor: string | null = null
      do {
        const result = await connection.request('model/list', {
          cursor,
          includeHidden: false,
          limit: this.config.modelPageSize,
        }, signal)
        if (!Array.isArray(result.data)) throw new Error('codex-plugin-dsh: App Server returned invalid model list')
        models.push(...result.data.flatMap(value => {
          const parsed = catalogModel(value)
          return parsed === undefined ? [] : [parsed]
        }))
        cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null
      } while (cursor !== null)
      if (models.length === 0) throw new Error('codex-plugin-dsh: App Server returned no available models')
      return models
    } finally {
      await connection.close()
    }
  }

  private async openConnection(
    cwd: string,
    signal: AbortSignal,
    requestHandler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
    observer?: AppServerConnectionObserver,
  ): Promise<CodexAppServerConnection> {
    const executable = await this.ctx.subprocess.resolveExecutable(this.config.executable, this.config.env, signal)
    const batchShim = process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(executable).toLowerCase())
    const commandInterpreter = batchShim
      ? await this.ctx.subprocess.resolveExecutable('cmd.exe', this.config.env, signal)
      : undefined
    const invocation = codexAppServerInvocation(executable, this.config.env, process.platform, commandInterpreter)
    const child: SubprocessHandle = this.ctx.subprocess.spawn({
      argv: [...invocation.argv],
      cwd,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: this.config.stderrMaxBytes },
      },
      graceMs: this.config.disposeGraceMs,
      env: invocation.env,
    })
    return new CodexAppServerConnection(child, requestHandler, observer)
  }

  private async handleServerRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: deniedDecision(params, false) }
      case 'item/permissions/requestApproval':
        return { permissions: {}, scope: 'turn' }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null }
      case 'item/tool/requestUserInput':
        throw new Error('codex-plugin-dsh: App Server requested interactive user input, which this adapter does not yet bridge')
      default:
        throw new Error(`codex-plugin-dsh: unsupported App Server request ${JSON.stringify(method)}`)
    }
  }
}
