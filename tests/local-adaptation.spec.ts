import { describe, expect, it } from 'vitest'
import {
  ToolCallId,
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  codexDynamicToolCall,
  codexDynamicToolResult,
  codexDynamicTools,
  codexToolName,
  codexToolNames,
} from '../src/tools.ts'
import { prepareCodexHistory, responseItems } from '../src/history.ts'

const provider = 'codex-app-server'
const model = 'gpt-6.3-astra'
const resolveImage = async (): Promise<string> => 'data:image/png;base64,AA=='

function tool(name: string): ToolSchema {
  return { name, description: name, parameters: { type: 'object', properties: {} } }
}

function user(text: string) {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

function developerTool(toolName: string) {
  return createDeveloperMessage({
    source: { kind: 'user' },
    content: [{ type: 'tool-addition', toolName }],
  })
}

describe('local DSH 0.2.2 adaptation', () => {
  it('maps MCP tool names across the Codex boundary and rejects collisions', () => {
    expect(codexToolName('mcp__memory__search')).toBe('srv__memory__search')
    expect(codexToolName('bash')).toBe('bash')

    const names = codexToolNames([tool('mcp__memory__search'), tool('bash')])
    expect(names.get('mcp__memory__search')).toBe('srv__memory__search')

    const dynamic = codexDynamicTools([tool('mcp__memory__search'), tool('bash')])
    expect(dynamic[0]?.tools.map(item => item.name)).toEqual(['srv__memory__search', 'bash'])

    expect(() => codexDynamicTools([tool('mcp__memory__search'), tool('srv__memory__search')])).toThrow(/both map/)
  })

  it('maps an App Server dynamic tool call back to its DSH tool name', () => {
    const available = new Set(['mcp__memory__search'])
    const call = codexDynamicToolCall({
      namespace: 'dsh',
      tool: 'srv__memory__search',
      threadId: 'thread',
      turnId: 'turn',
      callId: 'call',
      arguments: '{}',
    }, available)
    expect(call.tool).toBe('mcp__memory__search')
  })

  it('imports DSH 0.2.2 messages and maps historical tool names', async () => {
    const assistant = createAssistantMessage({
      content: [{
        type: 'tool-call',
        id: ToolCallId('call-1'),
        name: 'mcp__memory__search',
        arguments: '{}',
      }],
      source: { provider, model },
    })
    const history = await prepareCodexHistory(
      [createSystemMessage('system prompt'), assistant, developerTool('mcp__memory__search'), user('run it')],
      provider,
      resolveImage,
      true,
    )
    const functionCall = history.injectItems.find(item => item.type === 'function_call')
    expect(functionCall?.name).toBe('srv__memory__search')
    expect(history.injectItems.some(item => item.type === 'message' && item.role === 'system')).toBe(true)
    expect(history.turnInput).toEqual([{ type: 'text', text: 'run it', text_elements: [] }])
  })

  it('treats a trailing developer tool update as non-user input', async () => {
    const history = await prepareCodexHistory(
      [createSystemMessage('system prompt'), user('current input'), developerTool('mcp__memory__search')],
      provider,
      resolveImage,
      true,
    )
    expect(history.turnInput).toEqual([{ type: 'text', text: 'current input', text_elements: [] }])
    expect(history.injectItems.some(item => item.type === 'function_call')).toBe(false)
  })

  it('maps a tool-role result and skips developer updates while steering', async () => {
    const result = createToolResultMessage({
      callId: ToolCallId('call-1'),
      content: [{ type: 'text', text: 'tool output' }],
      isError: false,
    })
    expect(await responseItems([result], resolveImage)).toEqual([{
      type: 'function_call_output',
      call_id: 'call-1',
      output: 'tool output',
    }])

    const continuation = await codexDynamicToolResult(
      [result, developerTool('mcp__memory__search'), user('continue')],
      'call-1',
      resolveImage,
    )
    expect(continuation.response).toEqual({
      contentItems: [{ type: 'inputText', text: 'tool output' }],
      success: true,
    })
    expect(continuation.steerInput).toEqual([{ type: 'text', text: 'continue', text_elements: [] }])
  })

  it('reads the DSH 0.2.2 replay envelope', async () => {
    const checkpoint = createAssistantMessage({
      content: [{ type: 'text', text: 'done' }],
      source: {
        provider,
        model,
        replayState: {
          response: {
            kind: 'codex-app-server',
            version: 1,
            threadId: 'thread-1',
            turnId: 'turn-1',
            sessionId: 'session-1',
            toolSignature: 'sig',
          },
        },
      },
    })
    const history = await prepareCodexHistory(
      [user('first'), checkpoint, user('next')],
      provider,
      resolveImage,
    )
    expect(history.checkpoint?.threadId).toBe('thread-1')
    expect(history.turnInput).toEqual([{ type: 'text', text: 'next', text_elements: [] }])
  })

  it('accepts an identity-free RequestUserInput as current input', async () => {
    const input = {
      role: 'user',
      content: [{ type: 'text', text: 'one-shot input' }],
    } as RequestMessage
    const history = await prepareCodexHistory([input], provider, resolveImage, true)
    expect(history.turnInput).toEqual([{ type: 'text', text: 'one-shot input', text_elements: [] }])
  })
})
