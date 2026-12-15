/**
 * Testes de isolamento por lead do cliente Mem0.
 * Todos os dados são fictícios; fetch é mockado (nenhuma chamada real).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/supabase-db', () => ({
  settingsDb: {
    get: vi.fn(async (key: string) => {
      if (key === 'mem0_enabled') return 'true'
      if (key === 'mem0_api_key') return 'm0-fake-test-key'
      return null
    }),
  },
}))

// Garante que o provider (filtro OR) não é mais usado
vi.mock('@mem0/vercel-ai-provider', () => ({
  getMemories: vi.fn(() => {
    throw new Error('provider getMemories não deve ser chamado')
  }),
  addMemories: vi.fn(() => {
    throw new Error('provider addMemories não deve ser chamado')
  }),
}))

import {
  fetchRelevantMemories,
  saveInteractionMemory,
  getAllUserMemories,
  clearMem0Cache,
} from './mem0-client'

const LEAD_A = '+5500900000001'
const LEAD_B = '+5500900000002'

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let fetchMock: ReturnType<typeof vi.fn>

function lastBody(): Record<string, unknown> {
  const call = fetchMock.mock.calls.at(-1)!
  return JSON.parse((call[1] as RequestInit).body as string)
}

beforeEach(() => {
  clearMem0Cache()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('fetchRelevantMemories', () => {
  it('busca em /v2/memories/search/ com AND user_id + app_id, sem OR e sem agent_id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    await fetchRelevantMemories('quero um orçamento', { user_id: LEAD_A, agent_id: 'agent-x' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.mem0.ai/v2/memories/search/')
    expect((init as RequestInit).method).toBe('POST')

    const body = lastBody()
    expect(body.filters).toEqual({ AND: [{ user_id: LEAD_A }, { app_id: 'smartzap' }] })
    expect(body.query).toBe('quero um orçamento')

    const raw = (init as RequestInit).body as string
    expect(raw).not.toContain('"OR"')
    expect(raw).not.toContain('agent_id')
    expect(raw).not.toContain('agent-x')
    // Nenhum escopo no topo do corpo (o provider espalhava user_id/agent_id/app_id)
    expect(body).not.toHaveProperty('user_id')
    expect(body).not.toHaveProperty('agent_id')
    expect(body).not.toHaveProperty('app_id')
  })

  it('sem telefone não chama a API e retorna contexto vazio', async () => {
    const r1 = await fetchRelevantMemories('oi', { user_id: '' })
    const r2 = await fetchRelevantMemories('oi', { user_id: '   ' })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r3 = await fetchRelevantMemories('oi', { user_id: undefined as any })

    expect(fetchMock).not.toHaveBeenCalled()
    for (const r of [r1, r2, r3]) {
      expect(r).toEqual({ systemPromptAddition: '', memoryCount: 0 })
    }
  })

  it('descarta memórias de outro user_id e memórias sem user_id (escopo do agente)', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        { id: '1', memory: 'Prefere contato à tarde', user_id: LEAD_A },
        { id: '2', memory: 'Pedido já foi passado para a equipe do gerente', user_id: LEAD_B },
        { id: '3', memory: 'Assistant has forwarded the request to the manager', agent_id: 'agent-x' },
        { id: '4', memory: 'Outra memória sem dono', user_id: null },
      ])
    )

    const result = await fetchRelevantMemories('oi', { user_id: LEAD_A })

    expect(result.memoryCount).toBe(1)
    expect(result.systemPromptAddition).toContain('Prefere contato à tarde')
    expect(result.systemPromptAddition).not.toContain('equipe do gerente')
    expect(result.systemPromptAddition).not.toContain('forwarded')
    expect(result.systemPromptAddition).not.toContain('sem dono')
  })

  it('aceita resposta no formato { results: [...] }', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ results: [{ id: '1', memory: 'Mora em cidade fictícia', user_id: LEAD_A }] })
    )
    const result = await fetchRelevantMemories('oi', { user_id: LEAD_A })
    expect(result.memoryCount).toBe(1)
  })

  it('erro HTTP do Mem0 → contexto vazio sem lançar', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'boom' }, 500))
    await expect(fetchRelevantMemories('oi', { user_id: LEAD_A })).resolves.toEqual({
      systemPromptAddition: '',
      memoryCount: 0,
    })
  })

  it('falha de rede do Mem0 → contexto vazio sem lançar', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'))
    await expect(fetchRelevantMemories('oi', { user_id: LEAD_A })).resolves.toEqual({
      systemPromptAddition: '',
      memoryCount: 0,
    })
  })

  it('timeout do Mem0 → contexto vazio sem lançar', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementationOnce(() => new Promise(() => {}))

    const promise = fetchRelevantMemories('oi', { user_id: LEAD_A })
    await vi.advanceTimersByTimeAsync(3500)

    await expect(promise).resolves.toEqual({ systemPromptAddition: '', memoryCount: 0 })
  })
})

describe('saveInteractionMemory', () => {
  const msgs = [
    { role: 'user' as const, content: 'Olá' },
    { role: 'assistant' as const, content: 'Oi! Como posso ajudar?' },
  ]

  it('grava com user_id + app_id e sem agent_id como escopo', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'm1', event: 'ADD' }]))

    const ok = await saveInteractionMemory(msgs, { user_id: LEAD_A, agent_id: 'agent-x' })

    expect(ok).toBe(true)
    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.mem0.ai/v1/memories/')
    const body = lastBody()
    expect(body.user_id).toBe(LEAD_A)
    expect(body.app_id).toBe('smartzap')
    expect(body).not.toHaveProperty('agent_id')
    expect(body).not.toHaveProperty('run_id')
    // agente só como metadata
    expect(body.metadata).toEqual({ agent_id: 'agent-x' })
    expect(body.messages).toEqual([
      { role: 'user', content: 'Olá' },
      { role: 'assistant', content: 'Oi! Como posso ajudar?' },
    ])
  })

  it('sem agent_id não envia metadata', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))
    await saveInteractionMemory(msgs, { user_id: LEAD_A })
    const raw = (fetchMock.mock.calls[0][1] as RequestInit).body as string
    expect(raw).not.toContain('agent_id')
  })

  it('sem telefone não grava', async () => {
    const ok = await saveInteractionMemory(msgs, { user_id: '' })
    expect(ok).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falha do Mem0 → false sem lançar', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 503))
    await expect(saveInteractionMemory(msgs, { user_id: LEAD_A })).resolves.toBe(false)
    fetchMock.mockRejectedValueOnce(new Error('network down'))
    await expect(saveInteractionMemory(msgs, { user_id: LEAD_A })).resolves.toBe(false)
  })
})

describe('getAllUserMemories', () => {
  it('filtra com AND user_id + app_id e descarta memórias de outros leads', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        { id: '1', memory: 'Do lead A', user_id: LEAD_A },
        { id: '2', memory: 'Do lead B', user_id: LEAD_B },
        { id: '3', memory: 'Do agente', agent_id: 'agent-x' },
      ])
    )

    const result = await getAllUserMemories(LEAD_A)

    const body = lastBody()
    expect(body.filters).toEqual({ AND: [{ user_id: LEAD_A }, { app_id: 'smartzap' }] })
    expect(JSON.stringify(body)).not.toContain('"OR"')
    expect(result.count).toBe(1)
    expect(result.memories.map((m) => m.id)).toEqual(['1'])
  })

  it('sem telefone não chama a API', async () => {
    const result = await getAllUserMemories('')
    expect(result).toEqual({ memories: [], count: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
