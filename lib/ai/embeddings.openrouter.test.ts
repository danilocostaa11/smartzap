import { describe, it, expect, vi } from 'vitest'

import { canUseOpenRouterEmbeddingFallback, generateQueryEmbeddingViaOpenRouter, type EmbeddingConfig } from './embeddings'

const config: EmbeddingConfig = { provider: 'google', model: 'gemini-embedding-001', dimensions: 768 }

describe('embedding via OpenRouter (fallback da busca)', () => {
  it('só vale para o mesmo modelo Gemini (vetores compatíveis)', () => {
    expect(canUseOpenRouterEmbeddingFallback(config)).toBe(true)
    expect(canUseOpenRouterEmbeddingFallback({ ...config, provider: 'openai', model: 'text-embedding-3-small' })).toBe(false)
  })

  it('pede google/<modelo> com a mesma dimensão e devolve o vetor', async () => {
    const vec = Array.from({ length: 768 }, (_, i) => i / 768)
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: vec }] }), { status: 200 }))
    const out = await generateQueryEmbeddingViaOpenRouter('onde fica o Terranoá?', config, 'k', fetchImpl as unknown as typeof fetch)

    expect(out).toHaveLength(768)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://openrouter.ai/api/v1/embeddings')
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'google/gemini-embedding-001', dimensions: 768 })
  })

  it('dimensão diferente da indexada é erro (não quebra o pgvector)', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 }))
    await expect(
      generateQueryEmbeddingViaOpenRouter('x', config, 'k', fetchImpl as unknown as typeof fetch)
    ).rejects.toThrow('dimensão 2')
  })

  it('HTTP de erro vira exceção', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 401 }))
    await expect(
      generateQueryEmbeddingViaOpenRouter('x', config, 'k', fetchImpl as unknown as typeof fetch)
    ).rejects.toThrow('HTTP 401')
  })
})
