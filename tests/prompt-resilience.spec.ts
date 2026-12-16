import type { Context } from '@deepseek-ai/cordis'
import {
  createSystemMessage,
  createUserMessage,
  type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import {
  CodexAppServerAdapter,
  codexIsolationConfig,
  codexMessageBlockType,
  codexMessagePhase,
  type AdapterConfig,
} from '../src/adapter.ts'
import { prepareCodexPrompt } from '../src/history.ts'

const config: AdapterConfig = {
  executable: 'codex',
  contextWindow: 922_000,
  contextWindows: {},
  env: {},
  modelCacheMs: 300_000,
  catalogTimeoutMs: 30_000,
  turnTimeoutMs: 0,
  idleTimeoutMs: 1_800_000,
  requestTimeoutMs: 60_000,
  settleTimeoutMs: 15_000,
  allowReasoningLoss: true,
  disposeGraceMs: 3_000,
  stderrMaxBytes: 16_384,
  modelPageSize: 100,
}

function adapterInternals(adapter: CodexAppServerAdapter) {
  return adapter as unknown as {
    loadModels(signal: AbortSignal): Promise<readonly unknown[]>
    models(signal?: AbortSignal): Promise<readonly unknown[]>
    cachedModels?: { readonly expiresAt: number; readonly models: readonly unknown[] }
    resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<{
      id: string
      name: string
      context?: { contextWindow?: number }
    }>
  }
}

describe('Codex prompt and message mapping', () => {
  it('keeps DSH system text in history so Codex base instructions remain active', () => {
    const system = createSystemMessage('DSH system prompt')
    const user = createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } })
    const prompt = prepareCodexPrompt(undefined, [system, user] as RequestMessage[])
    expect(prompt.baseInstructions).toBeUndefined()
    expect(prompt.messages).toEqual([system, user])
  })

  it('uses an explicit system prompt as base instructions without removing system messages', () => {
    const system = createSystemMessage('message system')
    const user = createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } })
    const prompt = prepareCodexPrompt('explicit system', [system, user] as RequestMessage[])
    expect(prompt.baseInstructions).toBe('explicit system')
    expect(prompt.messages).toEqual([system, user])
  })

  it('keeps ordinary prompts untouched when there is no system prompt', () => {
    const user = createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } })
    const prompt = prepareCodexPrompt(undefined, [user] as RequestMessage[])
    expect(prompt.baseInstructions).toBeUndefined()
    expect(prompt.messages).toEqual([user])
  })

  it('maps all Codex assistant text phases to visible text', () => {
    expect(codexMessagePhase(undefined)).toBeNull()
    expect(codexMessagePhase('commentary')).toBe('commentary')
    expect(codexMessagePhase('partial_answer')).toBe('partial_answer')
    expect(codexMessagePhase('final_answer')).toBe('final_answer')
    expect(() => codexMessagePhase('unknown')).toThrow(/unknown agent message phase/)
    expect(codexMessageBlockType('commentary')).toBe('text')
    expect(codexMessageBlockType('partial_answer')).toBe('text')
    expect(codexMessageBlockType('final_answer')).toBe('text')
    expect(codexMessageBlockType(null)).toBe('text')
  })
})

describe('Codex isolation and catalog resilience', () => {
  it('disables Codex native orchestration and host capabilities', () => {
    const isolation = codexIsolationConfig({
      mcp_servers: { custom: {} },
      apps: { _default: {}, custom: {} },
    }) as {
      features: Record<string, boolean>
      agents: { enabled: boolean }
      web_search: string
      tools: { view_image: boolean }
      apps: Record<string, { enabled: boolean }>
      mcp_servers: Record<string, { enabled: boolean }>
    }
    expect(isolation.features.code_mode_host).toBe(false)
    expect(isolation.features.computer_use).toBe(false)
    expect(isolation.features.browser_use).toBe(false)
    expect(isolation.features.shell_tool).toBe(false)
    expect(isolation.features.unified_exec).toBe(false)
    expect(isolation.features.multi_agent).toBe(false)
    expect(isolation.agents.enabled).toBe(false)
    expect(isolation.web_search).toBe('disabled')
    expect(isolation.tools.view_image).toBe(false)
    expect(isolation.apps._default?.enabled).toBe(false)
    expect(isolation.apps.custom?.enabled).toBe(false)
    expect(isolation.mcp_servers.custom?.enabled).toBe(false)
  })

  it('keeps the last catalog when a refresh fails transiently', async () => {
    const adapter = new CodexAppServerAdapter({} as Context, config)
    const internals = adapterInternals(adapter)
    const stale = [{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', supportedReasoningEfforts: [], inputModalities: ['text'] }]
    internals.cachedModels = { expiresAt: Date.now() - 1, models: stale }
    let loads = 0
    internals.loadModels = async () => {
      loads += 1
      throw new Error('workspace routing discovery timed out')
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(internals.models()).resolves.toBe(stale)
      await expect(internals.models()).resolves.toBe(stale)
      expect(loads).toBe(1)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/using stale model catalog/))
    } finally {
      warn.mockRestore()
    }
  })

  it('falls back to configured metadata when no catalog has ever loaded', async () => {
    const adapter = new CodexAppServerAdapter({} as Context, config)
    const internals = adapterInternals(adapter)
    internals.loadModels = async () => {
      throw new Error('workspace routing discovery timed out')
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(internals.resolveModel('codex-app-server', 'gpt-6.3-astra')).resolves.toMatchObject({
        id: 'gpt-6.3-astra',
        name: 'gpt-6.3-astra',
        context: { contextWindow: 922_000 },
      })
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/using configured metadata/))
    } finally {
      warn.mockRestore()
    }
  })
})
