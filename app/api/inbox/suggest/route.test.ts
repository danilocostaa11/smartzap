// @vitest-environment node
/** A sugestão ao operador não pode levar a transcrição do áudio do contato. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ suggestion: '', listMessages: vi.fn() }))

vi.mock('ai', () => ({
  tool: (t: unknown) => t,
  streamText: ({ tools }: { tools: { suggest: { execute: (p: unknown) => Promise<unknown> } } }) => ({
    fullStream: (async function* () {
      yield await tools.suggest.execute({ suggestion: mocks.suggestion, sentiment: 'neutral', confidence: 0.9 })
    })(),
  }),
}))
vi.mock('@/lib/supabase-server', () => ({
  createClient: async () => {
    const query = { select: () => query, eq: () => query, single: async () => ({ data: { id: 'a1', model: 'm', system_prompt: 'p' }, error: null }) }
    return { from: () => query }
  },
}))
vi.mock('@/lib/ai/ai-center-config', () => ({ getAiDirectConfig: async () => ({ provider: 'test' }) }))
vi.mock('@/lib/ai/direct-model', () => ({ createDirectModel: async () => ({ model: {}, modelId: 'm' }) }))
vi.mock('@/lib/inbox/inbox-db', () => ({
  inboxDb: { getConversation: async () => ({ ai_agent_id: 'a1', phone: '+5511999999999' }), listMessages: mocks.listMessages },
}))

import { POST } from './route'

const SPOKEN = 'eu queria saber o endereço do terreno'

async function suggest(suggestion: string) {
  mocks.suggestion = suggestion
  const res = await POST(new Request('http://localhost/api/inbox/suggest', {
    method: 'POST',
    body: JSON.stringify({ conversationId: '22222222-2222-4222-8222-222222222222' }),
  }))
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.listMessages.mockResolvedValue({
    messages: [{ direction: 'inbound', message_type: 'audio', content: `🎤 [áudio transcrito] ${SPOKEN}` }],
  })
})
afterEach(() => vi.restoreAllMocks())

describe('POST /api/inbox/suggest', () => {
  it('tira a transcrição da sugestão', async () => {
    const { body } = await suggest(`🎤 [áudio transcrito] ${SPOKEN}\n\nFica na Lapa.`)
    expect(body.suggestion).toBe('Fica na Lapa.')
  })

  it('sugestão normal fica igual', async () => {
    expect((await suggest('Claro! Posso te mandar a localização?')).body.suggestion).toBe('Claro! Posso te mandar a localização?')
  })

  it('sugestão que era só a transcrição não é entregue', async () => {
    expect((await suggest(SPOKEN)).status).toBe(500)
  })
})
