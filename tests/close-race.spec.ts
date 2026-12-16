import { PassThrough } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { describe, expect, it } from 'vitest'
import { GuardedOutput } from '../src/app-server.ts'

describe('App Server close race', () => {
  it('drops a late JSON-RPC error response after the connection closes', async () => {
    const input = new PassThrough()
    const target = new PassThrough()
    const errors: Error[] = []
    target.on('error', error => { errors.push(error) })

    const output = new GuardedOutput(target)
    const transport = new JsonRpcLineTransport(input, output)
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    transport.onRequest(async () => {
      started.resolve()
      await late.promise
    })
    transport.start()
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'blocked' })}\n`)
    await started.promise

    output.markClosed()
    transport.close()
    target.end()
    late.reject(new Error('handler failed after close'))
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(errors).toEqual([])
  })
})
