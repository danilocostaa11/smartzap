import { describe, it, expect, vi } from 'vitest'

import { fetchOpenAICompatibleModels, normalizeOpenAICompatibleBaseUrl } from './openai-compatible'

describe('normalizeOpenAICompatibleBaseUrl', () => {
  it('aceita https e remove barras finais', () => {
    expect(normalizeOpenAICompatibleBaseUrl(' https://proxy.exemplo.com/v1/ ')).toBe('https://proxy.exemplo.com/v1')
  })

  it('aceita http só em localhost', () => {
    expect(normalizeOpenAICompatibleBaseUrl('http://localhost:8317/v1')).toBe('http://localhost:8317/v1')
    expect(normalizeOpenAICompatibleBaseUrl('http://proxy.exemplo.com/v1')).toBeNull()
  })

  it('rejeita vazio, lixo, outros protocolos e credenciais na URL', () => {
    expect(normalizeOpenAICompatibleBaseUrl('')).toBeNull()
    expect(normalizeOpenAICompatibleBaseUrl('não é url')).toBeNull()
    expect(normalizeOpenAICompatibleBaseUrl('ftp://x.com')).toBeNull()
    expect(normalizeOpenAICompatibleBaseUrl('https://user:pass@x.com/v1')).toBeNull()
  })
})

describe('fetchOpenAICompatibleModels', () => {
  it('lê GET <base>/models com Bearer e devolve ids ordenados', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 'gemini-2.5-pro' }, { id: 'gemini-2.5-flash' }, { foo: 1 }] }), { status: 200 })
    )
    const models = await fetchOpenAICompatibleModels('https://p.exemplo.com/v1', 'k', fetchImpl as unknown as typeof fetch)

    expect(models.map((m) => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro'])
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://p.exemplo.com/v1/models')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k')
  })

  it('erro HTTP vira exceção com status', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 401 }))
    await expect(
      fetchOpenAICompatibleModels('https://p.exemplo.com/v1', 'k', fetchImpl as unknown as typeof fetch)
    ).rejects.toMatchObject({ status: 401 })
  })
})
