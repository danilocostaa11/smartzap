import { describe, it, expect, vi } from 'vitest'

import {
  OPENROUTER_DEFAULT_REASONING_BUDGET,
  resolveOpenRouterModelId,
  withOpenRouterDefaultReasoning,
} from './providers'

const URL_CHAT = 'https://openrouter.ai/api/v1/chat/completions'

function capture() {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) })
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  return { calls, baseFetch }
}

describe('withOpenRouterDefaultReasoning', () => {
  it('Gemini 2.5 Flash: liga raciocínio e soma o orçamento ao max_tokens', async () => {
    const { calls, baseFetch } = capture()
    const f = withOpenRouterDefaultReasoning('google/gemini-2.5-flash', baseFetch)
    await f(URL_CHAT, { method: 'POST', body: JSON.stringify({ model: 'google/gemini-2.5-flash', max_tokens: 1024, messages: [] }) })

    expect(calls[0].body.reasoning).toEqual({ max_tokens: OPENROUTER_DEFAULT_REASONING_BUDGET })
    expect(calls[0].body.max_tokens).toBe(1024 + OPENROUTER_DEFAULT_REASONING_BUDGET)
    // system/messages/tools seguem intactos
    expect(calls[0].body.messages).toEqual([])
  })

  it('não sobrescreve reasoning já enviado', async () => {
    const { calls, baseFetch } = capture()
    const f = withOpenRouterDefaultReasoning('google/gemini-2.5-flash', baseFetch)
    await f(URL_CHAT, { method: 'POST', body: JSON.stringify({ reasoning: { effort: 'low' }, max_tokens: 1024 }) })
    expect(calls[0].body.reasoning).toEqual({ effort: 'low' })
    expect(calls[0].body.max_tokens).toBe(1024)
  })

  it('modelos com raciocínio padrão próprio (ex.: Gemini 3.x, GPT-4.1) não são alterados', async () => {
    const { baseFetch } = capture()
    expect(withOpenRouterDefaultReasoning('google/gemini-3.8-flash', baseFetch)).toBe(baseFetch)
    expect(withOpenRouterDefaultReasoning('openai/gpt-4.1-mini', baseFetch)).toBe(baseFetch)
  })

  it('outras rotas (ex.: /embeddings) passam sem alteração', async () => {
    const { calls, baseFetch } = capture()
    const f = withOpenRouterDefaultReasoning('google/gemini-2.5-flash', baseFetch)
    await f('https://openrouter.ai/api/v1/embeddings', { method: 'POST', body: JSON.stringify({ input: 'x' }) })
    expect(calls[0].body.reasoning).toBeUndefined()
  })
})

describe('resolveOpenRouterModelId', () => {
  it('mantém ids org/modelo', () => {
    expect(resolveOpenRouterModelId('google/gemini-2.5-flash')).toBe('google/gemini-2.5-flash')
  })
})
