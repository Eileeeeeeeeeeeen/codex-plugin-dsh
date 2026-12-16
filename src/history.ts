/** DSH message history mapping and durable Codex thread checkpoints. */

import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, RequestMessage, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { codexToolName } from './tools.ts'

/** Replay data persisted on each successful DSH assistant message. */
export interface CodexReplayState {
  readonly kind: 'codex-app-server'
  readonly version: 1
  readonly threadId: string
  readonly turnId: string
  readonly sessionId: string
  /** DSH tool catalog persisted by the App Server thread, absent on older plugin checkpoints. */
  readonly toolSignature?: string
}

/** App Server text input for the current turn. */
export interface CodexTextInput {
  readonly type: 'text'
  readonly text: string
  readonly text_elements: readonly []
}

/** App Server inline image input for the current turn. */
export interface CodexImageInput {
  readonly type: 'image'
  readonly url: string
}

/** Resolve one durable DSH image reference to an App Server-safe inline URL. */
export type CodexImageUrlResolver = (attachment: ImageAttachmentRef) => Promise<string>

/** History work required before the current App Server turn starts. */
export interface PreparedCodexHistory {
  readonly checkpoint?: CodexReplayState
  readonly injectItems: readonly Record<string, unknown>[]
  readonly turnInput: readonly (CodexTextInput | CodexImageInput)[]
}

/** DSH prompt material prepared for one Codex App Server thread. */
export interface PreparedCodexPrompt {
  /** DSH system prompt promoted to Codex base instructions. */
  readonly baseInstructions?: string
  /** DSH messages after system prompts are removed from ordinary history. */
  readonly messages: readonly RequestMessage[]
}

/**
 * Convert the DSH system prompt into Codex base instructions.
 *
 * DSH currently supplies the system prompt as a system-role message rather than
 * `GenerateOptions.system`. Leaving it in ordinary history alongside Codex's
 * own base prompt gives the model two conflicting instruction sets. Promote it
 * to `baseInstructions` and keep it out of the imported message history.
 */
export function prepareCodexPrompt(
  explicitSystem: string | undefined,
  messages: readonly RequestMessage[],
): PreparedCodexPrompt {
  const parts: string[] = []
  if (explicitSystem !== undefined && explicitSystem.trim().length > 0) parts.push(explicitSystem)
  for (const message of messages) {
    if (message.role !== 'system') continue
    for (const block of message.content) {
      if (block.type === 'text' && block.text.trim().length > 0) parts.push(block.text)
    }
  }
  const baseInstructions = parts.length > 0 ? parts.join('\n\n') : undefined
  return {
    ...baseInstructions === undefined ? {} : { baseInstructions },
    messages: messages.some(message => message.role === 'system')
      ? messages.filter(message => message.role !== 'system')
      : messages,
  }
}

function replayState(value: unknown): CodexReplayState | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const envelope = value as Record<string, unknown>
  const payload = 'response' in envelope ? envelope.response : envelope
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const candidate = payload as Record<string, unknown>
  if (candidate.kind !== 'codex-app-server' || candidate.version !== 1) return undefined
  if (typeof candidate.threadId !== 'string' || candidate.threadId.length === 0) return undefined
  if (typeof candidate.turnId !== 'string' || candidate.turnId.length === 0) return undefined
  if (typeof candidate.sessionId !== 'string' || candidate.sessionId.length === 0) return undefined
  return {
    kind: 'codex-app-server',
    version: 1,
    threadId: candidate.threadId,
    turnId: candidate.turnId,
    sessionId: candidate.sessionId,
    ...typeof candidate.toolSignature === 'string' && candidate.toolSignature.length > 0
      ? { toolSignature: candidate.toolSignature }
      : {},
  }
}

function latestCheckpoint(
  messages: readonly RequestMessage[],
  provider: string,
  allowReasoningLoss: boolean,
): { readonly index: number; readonly state: CodexReplayState } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant' || message.source.kind !== 'model' || message.source.provider !== provider) continue
    const state = replayState(message.source.replayState)
    if (state === undefined) {
      if (message.content.some(block => block.type === 'tool-call')) continue
      if (allowReasoningLoss) continue
      throw new Error(
        'codex-plugin-dsh: a prior Codex response has no compatible App Server checkpoint; start a new session',
      )
    }
    return { index, state }
  }
  return undefined
}

function textBlocks(blocks: readonly ContentBlock[], label: string): string[] {
  return blocks.map((block) => {
    if (block.type !== 'text') {
      throw new Error(`codex-plugin-dsh: ${label} contains unsupported ${JSON.stringify(block.type)} content`)
    }
    return block.text
  })
}

function isCurrentTurnInput(message: RequestMessage): boolean {
  return message.role === 'user'
    && message.source?.kind !== 'tool'
    && message.content.length > 0
    && message.content.every(block => block.type === 'text' || block.type === 'image')
}

async function inputContent(
  blocks: readonly ContentBlock[],
  label: string,
  resolveImageUrl: CodexImageUrlResolver,
): Promise<Record<string, unknown>[]> {
  return Promise.all(blocks.map(async (block) => {
    if (block.type === 'text') return { type: 'input_text', text: block.text }
    if (block.type === 'image') {
      return { type: 'input_image', image_url: await resolveImageUrl(block.attachment) }
    }
    throw new Error(`codex-plugin-dsh: ${label} contains unsupported ${JSON.stringify(block.type)} content`)
  }))
}

async function toolOutput(
  content: readonly ContentBlock[],
  label: string,
  resolveImageUrl: CodexImageUrlResolver,
): Promise<string | Record<string, unknown>[]> {
  if (content.every(item => item.type === 'text')) return textBlocks(content, label).join('\n')
  return inputContent(content, label, resolveImageUrl)
}

async function userHistoryItem(
  message: Extract<RequestMessage, { role: 'user' | 'system' }>,
  resolveImageUrl: CodexImageUrlResolver,
): Promise<Record<string, unknown>[]> {
  return [{
    type: 'message',
    role: message.role,
    content: await inputContent(message.content, 'user history', resolveImageUrl),
  }]
}

async function toolHistoryItem(
  message: ToolResultMessage,
  resolveImageUrl: CodexImageUrlResolver,
): Promise<Record<string, unknown>> {
  return {
    type: 'function_call_output',
    call_id: message.toolCallId,
    output: await toolOutput(
      message.content,
      `tool result ${JSON.stringify(String(message.toolCallId))}`,
      resolveImageUrl,
    ),
  }
}

interface AssistantHistoryOptions {
  readonly provider?: string
  readonly allowReasoningLoss?: boolean
  readonly droppedReasoning: { count: number }
}

function assistantHistoryItems(
  message: Extract<RequestMessage, { role: 'assistant' }>,
  options: AssistantHistoryOptions,
): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = []
  let text: Array<{ readonly type: 'output_text'; readonly text: string; readonly annotations: readonly [] }> = []
  const flushText = (): void => {
    if (text.length === 0) return
    items.push({ type: 'message', role: 'assistant', status: 'completed', content: text })
    text = []
  }
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        text.push({ type: 'output_text', text: block.text, annotations: [] })
        break
      case 'tool-call':
        flushText()
        items.push({
          type: 'function_call',
          call_id: block.id,
          name: codexToolName(block.name),
          arguments: block.arguments,
          status: 'completed',
        })
        break
      case 'reasoning': {
        const sameProvider = options.provider !== undefined && message.source.provider === options.provider
        if (sameProvider && options.allowReasoningLoss === true) {
          options.droppedReasoning.count += 1
          break
        }
        throw new Error(sameProvider
          ? 'codex-plugin-dsh: historical reasoning cannot be imported into Codex App Server; set allowReasoningLoss or start a new session'
          : 'codex-plugin-dsh: another provider\'s reasoning history cannot be imported into Codex App Server; start a new session')
      }
      case 'image':
        throw new Error(`codex-plugin-dsh: assistant history contains unsupported ${JSON.stringify(block.type)} content`)
      default:
        throw new Error('codex-plugin-dsh: assistant history contains an unsupported content block that App Server cannot import')
    }
  }
  flushText()
  return items
}

/** Options for mapping DSH history into injectable Responses items. */
export interface CodexResponseItemOptions {
  /** Current provider route, used to identify same-provider reasoning. */
  readonly provider?: string
  /** Allow dropping same-provider reasoning while rebuilding a Codex thread. */
  readonly allowReasoningLoss?: boolean
}

/** Map completed DSH history to raw Responses items accepted by `thread/inject_items`. */
export async function responseItems(
  messages: readonly RequestMessage[],
  resolveImageUrl: CodexImageUrlResolver,
  options: CodexResponseItemOptions = {},
): Promise<readonly Record<string, unknown>[]> {
  const droppedReasoning = { count: 0 }
  const items = await Promise.all(messages.map(async (message) => {
    switch (message.role) {
      case 'assistant':
        return assistantHistoryItems(message, {
          ...options,
          droppedReasoning,
        })
      case 'tool':
        return [await toolHistoryItem(message, resolveImageUrl)]
      case 'developer':
        return []
      case 'user':
      case 'system':
        return userHistoryItem(message, resolveImageUrl)
      default:
        throw new Error('codex-plugin-dsh: unsupported history role')
    }
  }))
  if (droppedReasoning.count > 0) {
    console.warn(
      `codex-plugin-dsh: dropped ${droppedReasoning.count} same-provider reasoning block(s) while rebuilding Codex history`,
    )
  }
  return items.flat()
}

/**
 * Split a DSH request into a pinned Codex checkpoint, completed history to import, and current user input.
 * @param messages - Exact DSH provider message sequence for this request.
 * @param provider - Registered Codex provider route.
 * @param ignoreCheckpoint - Rebuild from DSH history instead of reusing a persisted Codex thread.
 * @returns Work required to construct the matching App Server thread.
 */
export async function prepareCodexHistory(
  messages: readonly RequestMessage[],
  provider: string,
  resolveImageUrl: CodexImageUrlResolver,
  ignoreCheckpoint = false,
  allowReasoningLoss = false,
): Promise<PreparedCodexHistory> {
  const checkpoint = ignoreCheckpoint ? undefined : latestCheckpoint(messages, provider, allowReasoningLoss)
  const pending = checkpoint === undefined ? messages : messages.slice(checkpoint.index + 1)
  let inputStart = pending.length
  while (inputStart > 0) {
    const message = pending[inputStart - 1]
    if (message === undefined) break
    if (message.role === 'developer') {
      inputStart -= 1
      continue
    }
    if (isCurrentTurnInput(message)) {
      inputStart -= 1
      continue
    }
    break
  }
  const historical = pending.slice(0, inputStart)
  const current = pending.slice(inputStart).filter(message => message.role === 'user')
  if (current.length === 0) {
    throw new Error('codex-plugin-dsh: the current Codex turn has no user input')
  }
  const turnInput = (await Promise.all(current.map(message => Promise.all(message.content.map(async (block) => {
    if (block.type === 'text') {
      return { type: 'text' as const, text: block.text, text_elements: [] as const }
    }
    if (block.type === 'image') {
      return { type: 'image' as const, url: await resolveImageUrl(block.attachment) }
    }
    throw new Error(
      `codex-plugin-dsh: current user input contains unsupported ${JSON.stringify(block.type)} content`,
    )
  }))))).flat()
  if (turnInput.every(input => input.type === 'text' && input.text.trim().length === 0)) {
    throw new Error('codex-plugin-dsh: the current Codex turn is empty')
  }
  return {
    ...checkpoint === undefined ? {} : { checkpoint: checkpoint.state },
    injectItems: await responseItems(historical, resolveImageUrl, { provider, allowReasoningLoss }),
    turnInput,
  }
}
