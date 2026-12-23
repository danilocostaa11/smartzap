// @vitest-environment node
/**
 * Testes de integração do /api/ai/respond com Redis/QStash/DB simulados.
 *
 * Cenário principal: usuário manda 6 mensagens rápidas ("oi"); o webhook agenda
 * 6 jobs; os jobs executam fora de ordem e com jitter. Esperado: UMA chamada à IA
 * contendo TODAS as mensagens e UMA resposta enviada.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AIAgent, InboxConversation, InboxMessage } from '@/types'

const { fakeRedis, mocks } = await vi.hoisted(async () => {
  const { FakeRedis } = await import('@/tests/helpers/fake-redis')
  return {
    fakeRedis: new FakeRedis(),
    mocks: {
      getConversation: vi.fn(),
      listMessages: vi.fn(),
      createMessage: vi.fn(),
      updateConversation: vi.fn(),
      updateMessageContent: vi.fn(),
      processChatAgent: vi.fn(),
      sendWhatsAppMessage: vi.fn(),
      sendTypingIndicator: vi.fn(),
      dispatchAIRespondJob: vi.fn(),
      scheduleHandoffAlert: vi.fn(),
      applyInboundOptOut: vi.fn(),
      supabase: { current: null as unknown },
    },
  }
})

vi.mock('@/lib/redis', () => ({ redis: fakeRedis, isRedisConfigured: () => true }))
vi.mock('@/lib/qstash-request-auth', () => ({
  verifyQStashOrApiKey: vi.fn().mockResolvedValue({ valid: true, keyType: 'api' }),
}))
vi.mock('@/lib/auth', () => ({
  unauthorizedResponse: (error?: string) => new Response(JSON.stringify({ error }), { status: 401 }),
}))
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => mocks.supabase.current }))
vi.mock('@/lib/inbox/inbox-db', () => ({
  inboxDb: {
    getConversation: mocks.getConversation,
    listMessages: mocks.listMessages,
    createMessage: mocks.createMessage,
    updateConversation: mocks.updateConversation,
    updateMessageContent: mocks.updateMessageContent,
  },
}))
vi.mock('@/lib/whatsapp-credentials', () => ({ getWhatsAppCredentials: async () => ({ accessToken: 'meta-token' }) }))
vi.mock('@/lib/ai/ai-center-config', () => ({ getAiDirectConfig: async () => ({ openrouterApiKey: 'or-key' }) }))
vi.mock('@/lib/ai/agents/chat-agent', () => ({ processChatAgent: mocks.processChatAgent }))
vi.mock('@/lib/whatsapp-send', () => ({
  sendWhatsAppMessage: mocks.sendWhatsAppMessage,
  sendTypingIndicator: mocks.sendTypingIndicator,
}))
vi.mock('@/lib/handoff/handoff-alert', () => ({ scheduleHandoffAlert: mocks.scheduleHandoffAlert }))
vi.mock('@/lib/contacts/opt-out', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/contacts/opt-out')>()),
  applyInboundOptOut: mocks.applyInboundOptOut,
}))
vi.mock('@/lib/inbox/ai-dispatch', async () => {
  const actual = await vi.importActual<typeof import('@/lib/inbox/ai-dispatch')>('@/lib/inbox/ai-dispatch')
  return { ...actual, dispatchAIRespondJob: mocks.dispatchAIRespondJob }
})

import { createFakeSupabase } from '@/tests/helpers/fake-supabase-query'
import { markLatestInboundMessage } from '@/lib/inbox/ai-debounce'
import { POST } from './route'

// =============================================================================
// Fixtures
// =============================================================================

const CONVERSATION_ID = '22222222-2222-4222-8222-222222222222'
const DEBOUNCE_MS = 5000

const agent: AIAgent = {
  id: 'agent-1',
  name: 'Agente Teste',
  system_prompt: 'Você é um assistente.',
  model: 'gemini-2.5-flash',
  temperature: 0.7,
  max_tokens: 1024,
  is_active: true,
  is_default: true,
  debounce_ms: DEBOUNCE_MS,
  embedding_provider: null,
  embedding_model: null,
  embedding_dimensions: null,
  rerank_enabled: null,
  rerank_provider: null,
  rerank_model: null,
  rerank_top_k: null,
  rag_similarity_threshold: null,
  rag_max_results: null,
  handoff_enabled: false,
  handoff_instructions: null,
  booking_tool_enabled: false,
  allow_reactions: false,
  allow_quotes: false,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
}

const conversation = {
  id: CONVERSATION_ID,
  phone: '+5511999999999',
  contact_id: null,
  mode: 'bot',
  status: 'open',
  ai_agent_id: agent.id,
  human_mode_expires_at: null,
  automation_paused_until: null,
} as unknown as InboxConversation

/** "Banco" em memória de mensagens da conversa (ordem cronológica) */
let dbMessages: InboxMessage[] = []
let outboundCounter = 0

function addInbound(i: number, content = 'oi'): InboxMessage {
  const message = {
    id: `m${i}`,
    conversation_id: CONVERSATION_ID,
    direction: 'inbound',
    content,
    message_type: 'text',
    media_url: null,
    whatsapp_message_id: `wamid.${i}`,
    delivery_status: 'delivered',
    ai_response_id: null,
    ai_sentiment: null,
    ai_sources: null,
    payload: null,
    created_at: new Date(Date.now() + i).toISOString(),
  } as InboxMessage
  dbMessages.push(message)
  return message
}

/** Simula o que o webhook faz ao receber a mensagem i (persistir + marcar como mais recente) */
async function receiveInbound(i: number, at: number) {
  addInbound(i)
  await markLatestInboundMessage(CONVERSATION_ID, `wamid.${i}`, 300, at)
}

function jobRequest(messageId: string, extra: Record<string, unknown> = {}) {
  return new Request('http://localhost:3000/api/ai/respond', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
    body: JSON.stringify({ conversationId: CONVERSATION_ID, debounceMs: DEBOUNCE_MS, messageId, ...extra }),
  })
}

async function runJob(messageId: string, extra: Record<string, unknown> = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const response = await POST(jobRequest(messageId, extra) as any)
  return { status: response.status, body: await response.json() }
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// =============================================================================
// Setup
// =============================================================================

describe('POST /api/ai/respond — burst de mensagens', () => {
  beforeEach(() => {
    fakeRedis.clear()
    dbMessages = []
    outboundCounter = 0

    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    // Encurta os delays de "digitando" (setTimeout) para o teste rodar rápido
    const realSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, Math.min(ms ?? 0, 5))) as typeof setTimeout)

    mocks.supabase.current = createFakeSupabase({
      tables: {
        ai_agents: () => ({ data: agent, error: null }),
      },
    })

    mocks.getConversation.mockReset().mockResolvedValue(conversation)
    mocks.listMessages.mockReset().mockImplementation(async (_id: string, opts?: { limit?: number }) => {
      const limit = opts?.limit ?? 20
      const snapshot = [...dbMessages]
      return { messages: snapshot.slice(-limit), hasMore: snapshot.length > limit }
    })
    mocks.createMessage.mockReset().mockImplementation(async (dto: Partial<InboxMessage>) => {
      outboundCounter++
      const message = {
        id: `out-${outboundCounter}`,
        ai_response_id: null,
        ai_sentiment: null,
        ai_sources: null,
        media_url: null,
        payload: null,
        created_at: new Date().toISOString(),
        ...dto,
      } as InboxMessage
      dbMessages.push(message)
      return message
    })
    mocks.updateConversation.mockReset().mockResolvedValue(conversation)
    mocks.processChatAgent.mockReset().mockImplementation(async () => {
      await sleep(20) // simula latência do modelo
      return {
        success: true,
        response: { message: 'Olá! Como posso ajudar?', sentiment: 'neutral', shouldHandoff: false },
        latencyMs: 20,
        logId: 'log-1',
      }
    })
    mocks.sendWhatsAppMessage.mockReset().mockImplementation(async () => ({
      success: true,
      messageId: `wamid.out.${Math.random().toString(36).slice(2, 8)}`,
    }))
    mocks.sendTypingIndicator.mockReset().mockResolvedValue({ success: true })
    mocks.dispatchAIRespondJob.mockReset().mockResolvedValue(true)
    mocks.scheduleHandoffAlert.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // ===========================================================================

  it('6 mensagens rápidas → exatamente UMA chamada à IA, com TODAS as mensagens, e UMA resposta', async () => {
    const base = Date.now() - 20_000
    for (let i = 1; i <= 6; i++) {
      await receiveInbound(i, base + i * 400) // 6x "oi" em ~2,4s
    }

    // Jobs executam fora de ordem e com jitter (QStash não garante ordem)
    const order = shuffle([1, 2, 3, 4, 5, 6])
    const results = await Promise.all(
      order.map(async (i) => {
        await sleep(Math.floor(Math.random() * 30))
        return { i, ...(await runJob(`wamid.${i}`)) }
      })
    )

    const processed = results.filter((r) => r.body.success === true && !r.body.deduplicated)
    const superseded = results.filter((r) => r.body.reason === 'superseded')

    expect(processed).toHaveLength(1)
    expect(processed[0].i).toBe(6) // só o job da mensagem MAIS RECENTE responde
    expect(processed[0].body.answeredMessages).toBe(6)
    expect(superseded).toHaveLength(5)
    expect(results.every((r) => r.status === 200)).toBe(true)

    // IA chamada UMA vez, com as 6 mensagens do usuário
    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)
    const aiInput = mocks.processChatAgent.mock.calls[0][0]
    const inboundIds = aiInput.messages.filter((m: InboxMessage) => m.direction === 'inbound').map((m: InboxMessage) => m.id)
    expect(inboundIds).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])

    // UMA resposta enviada ao WhatsApp, com typing indicator na última mensagem do usuário
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendTypingIndicator).toHaveBeenCalledWith({ messageId: 'wamid.6' })

    // Estado final no Redis: lock liberado, marcador NÃO apagado, última respondida = m6
    expect(fakeRedis.has(`ai:lock:${CONVERSATION_ID}`)).toBe(false)
    expect(fakeRedis.peek<{ messageId: string }>(`ai:lastmsg:${CONVERSATION_ID}`)?.messageId).toBe('wamid.6')
    expect(fakeRedis.peek(`ai:lastanswered:${CONVERSATION_ID}`)).toBe('m6')
    expect(mocks.dispatchAIRespondJob).not.toHaveBeenCalled()
  })

  it('conversa longa: a IA recebe as 40 últimas mensagens, não só as 20 últimas', async () => {
    for (let i = 1; i <= 24; i++) {
      addInbound(i, `resposta ${i}`)
      await mocks.createMessage({ conversation_id: CONVERSATION_ID, direction: 'outbound', content: `pergunta ${i}`, message_type: 'text' })
    }
    await receiveInbound(25, Date.now() - 20_000)

    await runJob('wamid.25')

    const sent = mocks.processChatAgent.mock.calls[0][0].messages as InboxMessage[]
    expect(sent).toHaveLength(40)
    expect(sent.at(-1)?.id).toBe('m25')
  })

  it('jobs atrasados que chegam DEPOIS da resposta não geram segunda resposta', async () => {
    const base = Date.now() - 20_000
    for (let i = 1; i <= 6; i++) await receiveInbound(i, base + i * 400)

    const first = await runJob('wamid.6')
    expect(first.body.success).toBe(true)

    // Jobs 1..5 chegam atrasados (ex.: QStash com atraso) e o job 6 é reentregue (retry)
    for (const i of [3, 1, 5, 2, 4]) {
      const late = await runJob(`wamid.${i}`)
      expect(late.body.reason).toBe('superseded')
    }
    const retry = await runJob('wamid.6')
    expect(retry.body.deduplicated).toBe(true)

    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
  })

  it('ainda dentro da janela de debounce: job da última mensagem espera (user-still-typing)', async () => {
    await receiveInbound(1, Date.now() - 1000) // há 1s, debounce de 5s

    const result = await runJob('wamid.1')

    expect(result.body).toEqual({ skipped: true, reason: 'user-still-typing' })
    expect(mocks.processChatAgent).not.toHaveBeenCalled()
    expect(fakeRedis.has(`ai:lastmsg:${CONVERSATION_ID}`)).toBe(true) // marcador preservado
  })

  it('mensagem chega DURANTE a geração: o job novo é reagendado e depois responde só o que ficou pendente', async () => {
    const base = Date.now() - 20_000
    for (let i = 1; i <= 6; i++) await receiveInbound(i, base + i * 400)

    // Deixa a IA "pensando" até liberarmos
    let releaseAI!: () => void
    const aiGate = new Promise<void>((resolve) => (releaseAI = resolve))
    mocks.processChatAgent.mockImplementation(async () => {
      await aiGate
      return {
        success: true,
        response: { message: 'Resposta às 6 mensagens', sentiment: 'neutral', shouldHandoff: false },
        latencyMs: 1,
        logId: 'log-1',
      }
    })

    const job6 = runJob('wamid.6')
    await sleep(10) // job 6 já pegou o lock e está gerando

    // Mensagem 7 chega enquanto a IA gera → webhook marca como mais recente
    await receiveInbound(7, Date.now() - 10_000)
    const job7 = await runJob('wamid.7')

    expect(job7.body).toMatchObject({ skipped: true, reason: 'conversation-busy', rescheduled: true, attempt: 1 })
    expect(mocks.dispatchAIRespondJob).toHaveBeenCalledTimes(1)
    expect(mocks.dispatchAIRespondJob).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONVERSATION_ID, messageId: 'wamid.7', attempt: 1 })
    )

    releaseAI()
    const job6Result = await job6
    expect(job6Result.body.success).toBe(true)
    expect(job6Result.body.answeredMessages).toBe(6)

    // Job reagendado da mensagem 7 roda depois que o lock foi liberado
    mocks.processChatAgent.mockImplementation(async () => ({
      success: true,
      response: { message: 'Resposta à mensagem 7', sentiment: 'neutral', shouldHandoff: false },
      latencyMs: 1,
      logId: 'log-2',
    }))
    const job7Retry = await runJob('wamid.7', { attempt: 1 })

    expect(job7Retry.body.success).toBe(true)
    expect(job7Retry.body.answeredMessages).toBe(1) // só a m7 estava pendente

    // Duas gerações distintas (6 msgs, depois 1 msg) — nenhuma duplicada
    expect(mocks.processChatAgent).toHaveBeenCalledTimes(2)
    // No banco a ordem é [m1..m6, m7, out-1]: a m7 chegou ANTES da 1ª resposta ser salva.
    // A heurística "inbound após a última outbound" deixaria a m7 sem resposta; o marcador
    // ai:lastanswered (= m6) é o que garante que ela seja respondida. Para a IA, a m7
    // é reposicionada DEPOIS da resposta anterior (vez atual do usuário).
    expect(dbMessages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'out-1', 'out-2'])
    const secondCallMessages = mocks.processChatAgent.mock.calls[1][0].messages as InboxMessage[]
    expect(secondCallMessages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'out-1', 'm7'])
    expect(fakeRedis.peek(`ai:lastanswered:${CONVERSATION_ID}`)).toBe('m7')
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(2)
    expect(fakeRedis.has(`ai:lock:${CONVERSATION_ID}`)).toBe(false)
  })

  it('job reagendado que roda quando tudo já foi respondido não responde de novo', async () => {
    const base = Date.now() - 20_000
    for (let i = 1; i <= 6; i++) await receiveInbound(i, base + i * 400)

    await runJob('wamid.6')
    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)

    // Reentrega artificial do mesmo messageId com outro attempt (dedup por mensagem já segura)
    const retry = await runJob('wamid.6', { attempt: 1 })
    expect(retry.body.deduplicated).toBe(true)

    // Cenário sem dedup por mensagem (ex.: TTL expirou): o lock/pending segura
    await fakeRedis.del('ai:processed:wamid.6')
    const stale = await runJob('wamid.6', { attempt: 2 })
    expect(stale.body).toEqual({ skipped: true, reason: 'no-pending-inbound' })

    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
  })

  it('não consegue reagendar (QStash fora): devolve 503 para o QStash tentar de novo', async () => {
    const base = Date.now() - 20_000
    for (let i = 1; i <= 2; i++) await receiveInbound(i, base + i * 400)
    mocks.dispatchAIRespondJob.mockResolvedValue(false)

    // Simula lock ocupado por outro job
    await fakeRedis.set(`ai:lock:${CONVERSATION_ID}`, 'wamid.1', { nx: true, ex: 60 })

    const result = await runJob('wamid.2')
    expect(result.status).toBe(503)
    expect(result.body.reason).toBe('conversation-busy')
    expect(mocks.processChatAgent).not.toHaveBeenCalled()
  })

  it('Redis fora do ar: processa mesmo assim (fail-open) e não quebra', async () => {
    addInbound(1)
    fakeRedis.failing = true

    const result = await runJob('wamid.1')

    expect(result.status).toBe(200)
    expect(result.body.success).toBe(true)
    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
  })

  it('resposta com parágrafos continua sendo dividida em várias mensagens (split preservado)', async () => {
    const base = Date.now() - 20_000
    await receiveInbound(1, base)
    mocks.processChatAgent.mockImplementation(async () => ({
      success: true,
      response: { message: 'Parte 1\n\nParte 2\n\nParte 3', sentiment: 'positive', shouldHandoff: false },
      latencyMs: 1,
      logId: 'log-1',
    }))

    const result = await runJob('wamid.1')

    expect(result.body.success).toBe(true)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(3)
    expect(mocks.sendTypingIndicator).toHaveBeenCalledTimes(3)
    expect(mocks.sendWhatsAppMessage.mock.calls.map((c) => c[0].text)).toEqual(['Parte 1', 'Parte 2', 'Parte 3'])
  })

  // ===========================================================================
  // Hardening: guard de prefill + retry em vez de handoff
  // ===========================================================================

  it('job atrasado DEPOIS da resposta (sem Redis): histórico termina no bot → não chama a IA nem faz handoff', async () => {
    addInbound(1)
    dbMessages.push({
      id: 'out-prev',
      conversation_id: CONVERSATION_ID,
      direction: 'outbound',
      content: 'Olá! Como posso ajudar?',
      message_type: 'text',
      whatsapp_message_id: 'wamid.out.prev',
      delivery_status: 'sent',
      created_at: new Date().toISOString(),
    } as InboxMessage)
    fakeRedis.failing = true // fail-open: sem dedup, sem lastanswered, sem lock

    const result = await runJob('wamid.1')

    expect(result.status).toBe(200)
    expect(result.body.skipped).toBe(true)
    expect(mocks.processChatAgent).not.toHaveBeenCalled()
    expect(mocks.sendWhatsAppMessage).not.toHaveBeenCalled()
    expect(mocks.updateConversation).not.toHaveBeenCalled() // conversa continua em modo bot
    expect(mocks.createMessage).not.toHaveBeenCalled()
  })

  it('chat-agent pula a IA (prefill: nada pendente) → rota devolve skipped, sem handoff e sem resposta', async () => {
    await receiveInbound(1, Date.now() - 20_000)
    mocks.processChatAgent.mockImplementation(async () => ({
      success: true,
      skipped: true,
      skipReason: 'no-pending-user-message',
      latencyMs: 1,
    }))

    const result = await runJob('wamid.1')

    expect(result.status).toBe(200)
    expect(result.body).toEqual({ skipped: true, reason: 'no-pending-user-message' })
    expect(mocks.sendWhatsAppMessage).not.toHaveBeenCalled()
    expect(mocks.updateConversation).not.toHaveBeenCalled()
    expect(mocks.createMessage).not.toHaveBeenCalled()
    expect(fakeRedis.has(`ai:lock:${CONVERSATION_ID}`)).toBe(false)
  })

  it('passa à IA um deadline dentro do limite da função (maxDuration - margem para envio)', async () => {
    await receiveInbound(1, Date.now() - 20_000)
    const before = Date.now()

    await runJob('wamid.1')

    const input = mocks.processChatAgent.mock.calls[0][0]
    expect(typeof input.deadlineAt).toBe('number')
    // 300s de maxDuration - 40s de margem = 260s após o início do request
    expect(input.deadlineAt).toBeGreaterThanOrEqual(before + 260_000 - 1_000)
    expect(input.deadlineAt).toBeLessThanOrEqual(Date.now() + 260_000)
    // E, como sempre, o histórico enviado termina na mensagem do usuário
    const last = input.messages.at(-1) as InboxMessage
    expect(last.direction).toBe('inbound')
  })

  it('disjuntor: 20 respostas da IA na última hora → pausa a automação, nota interna, nada enviado', async () => {
    for (let i = 0; i < 20; i++) {
      dbMessages.push({ id: `old-out-${i}`, conversation_id: CONVERSATION_ID, direction: 'outbound', message_type: 'text', content: 'recusa', created_at: new Date(Date.now() - 30 * 60_000 + i * 1000).toISOString() } as InboxMessage)
    }
    await receiveInbound(1, Date.now() - 20_000)

    const result = await runJob('wamid.1')

    expect(result.body).toMatchObject({ skipped: true, reason: 'reply-limit' })
    expect(mocks.processChatAgent).not.toHaveBeenCalled()
    expect(mocks.sendWhatsAppMessage).not.toHaveBeenCalled()
    expect(mocks.scheduleHandoffAlert).not.toHaveBeenCalled()
    expect(mocks.updateConversation).toHaveBeenCalledWith(CONVERSATION_ID, expect.objectContaining({ automation_paused_by: 'ai_reply_limit' }))
    const notes = mocks.createMessage.mock.calls.map((c) => c[0]).filter((m) => m.message_type === 'internal_note')
    expect(notes).toHaveLength(1)
    expect(notes[0].content).toContain('IA pausada')
    expect(notes[0].content).not.toContain('dificuldades técnicas')
  })

  it('disjuntor: respostas antigas (mais de 1 h) não contam → IA responde normal', async () => {
    for (let i = 0; i < 25; i++) {
      dbMessages.push({ id: `old-out-${i}`, conversation_id: CONVERSATION_ID, direction: 'outbound', message_type: 'text', content: 'x', created_at: new Date(Date.now() - 2 * 60 * 60_000 + i * 1000).toISOString() } as InboxMessage)
    }
    await receiveInbound(1, Date.now() - 20_000)

    await runJob('wamid.1')

    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalled()
  })

  it('disjuntor desligado (AI_REPLY_LIMIT_PER_HOUR=0) → IA responde mesmo com muitas respostas recentes', async () => {
    vi.stubEnv('AI_REPLY_LIMIT_PER_HOUR', '0')
    for (let i = 0; i < 30; i++) {
      dbMessages.push({ id: `old-out-${i}`, conversation_id: CONVERSATION_ID, direction: 'outbound', message_type: 'text', content: 'x', created_at: new Date(Date.now() - 10 * 60_000).toISOString() } as InboxMessage)
    }
    await receiveInbound(1, Date.now() - 20_000)

    await runJob('wamid.1')

    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)
    vi.unstubAllEnvs()
  })

  it('IA responde vazio SEM pedir transferência (escolheu silêncio) → sem envio, sem handoff, sem nota', async () => {
    await receiveInbound(1, Date.now() - 20_000)
    mocks.processChatAgent.mockImplementation(async () => ({
      success: true,
      latencyMs: 1,
      response: { message: '', sentiment: 'neutral', confidence: 0.9, shouldHandoff: false },
    }))

    const result = await runJob('wamid.1')

    expect(result.status).toBe(200)
    expect(result.body).toEqual({ success: true, skipped: true, reason: 'empty-response' })
    expect(mocks.sendWhatsAppMessage).not.toHaveBeenCalled()
    expect(mocks.updateConversation).not.toHaveBeenCalled()
    expect(mocks.createMessage).not.toHaveBeenCalled()
    expect(mocks.scheduleHandoffAlert).not.toHaveBeenCalled()
  })

  it('IA responde vazio MAS pede transferência → handoff normal, sem mensagem de "dificuldades técnicas"', async () => {
    await receiveInbound(1, Date.now() - 20_000)
    mocks.processChatAgent.mockImplementation(async () => ({
      success: true,
      latencyMs: 1,
      response: { message: '   ', sentiment: 'neutral', confidence: 0.9, shouldHandoff: true, handoffReason: 'Pediu corretor', handoffSummary: 'Quer visitar' },
    }))

    const result = await runJob('wamid.1')

    expect(result.status).toBe(200)
    expect(mocks.sendWhatsAppMessage).not.toHaveBeenCalled()
    expect(mocks.updateConversation).toHaveBeenCalledWith(CONVERSATION_ID, { mode: 'human' })
    const notes = mocks.createMessage.mock.calls.map((c) => c[0]).filter((m) => m.message_type === 'internal_note')
    expect(notes).toHaveLength(1)
    expect(notes[0].content).toContain('Transferência para atendente')
    expect(mocks.scheduleHandoffAlert).toHaveBeenCalledTimes(1)
    expect(mocks.scheduleHandoffAlert.mock.calls[0][0]).toMatchObject({ source: 'ai-respond', reason: 'Pediu corretor' })
  })

  it('IA falha DEPOIS dos retries (success=false) → auto-handoff continua como antes', async () => {
    await receiveInbound(1, Date.now() - 20_000)
    mocks.processChatAgent.mockImplementation(async () => ({
      success: false,
      error: 'Service Unavailable',
      latencyMs: 1,
      response: {
        message: 'Desculpe, estou com dificuldades técnicas. Vou transferir você para um atendente.',
        sentiment: 'neutral',
        confidence: 0,
        shouldHandoff: true,
        handoffReason: 'Erro técnico: Service Unavailable',
      },
    }))

    const result = await runJob('wamid.1')

    expect(result.body).toMatchObject({ success: false, handedOff: true, error: 'Service Unavailable' })
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage.mock.calls[0][0].text).toContain('dificuldades técnicas')
    expect(mocks.updateConversation).toHaveBeenCalledWith(CONVERSATION_ID, { mode: 'human' })
    const notes = mocks.createMessage.mock.calls.map((c) => c[0]).filter((m) => m.message_type === 'internal_note')
    expect(notes).toHaveLength(1)
    expect(notes[0].content).toContain('Transferência automática')

    // Alerta de handoff agendado uma vez, com motivo "erro técnico" (sem detalhes do erro)
    expect(mocks.scheduleHandoffAlert).toHaveBeenCalledTimes(1)
    expect(mocks.scheduleHandoffAlert.mock.calls[0][0]).toMatchObject({
      conversationId: CONVERSATION_ID,
      reason: 'erro técnico',
      summary: null,
      source: 'ai-respond-error',
    })
  })

  it('handoff explícito pedido pela IA (shouldHandoff: true) continua exatamente como hoje', async () => {
    await receiveInbound(1, Date.now() - 20_000)
    mocks.processChatAgent.mockImplementation(async () => ({
      success: true,
      latencyMs: 1,
      logId: 'log-1',
      response: {
        message: 'Vou te transferir para um atendente.',
        sentiment: 'frustrated',
        confidence: 0.8,
        shouldHandoff: true,
        handoffReason: 'Cliente pediu humano',
        handoffSummary: 'Quer falar com atendente',
      },
    }))

    const result = await runJob('wamid.1')

    expect(result.body).toMatchObject({ success: true, handoff: true, answeredMessages: 1 })
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage.mock.calls[0][0].text).toBe('Vou te transferir para um atendente.')
    expect(mocks.updateConversation).toHaveBeenCalledWith(CONVERSATION_ID, { mode: 'human' })
    const note = mocks.createMessage.mock.calls.map((c) => c[0]).find((m) => m.message_type === 'internal_note')
    expect(note).toBeDefined()
    expect(note.payload).toMatchObject({ type: 'ai_handoff', reason: 'Cliente pediu humano', summary: 'Quer falar com atendente' })

    // Alerta de handoff agendado uma vez, com o mesmo horário da nota interna
    expect(mocks.scheduleHandoffAlert).toHaveBeenCalledTimes(1)
    const alert = mocks.scheduleHandoffAlert.mock.calls[0][0]
    expect(alert).toMatchObject({
      conversationId: CONVERSATION_ID,
      reason: 'Cliente pediu humano',
      summary: 'Quer falar com atendente',
      source: 'ai-respond',
    })
    expect(alert.handoffAt.toISOString()).toBe(note.payload.timestamp)
  })

  it('resposta normal (sem handoff) não agenda alerta', async () => {
    await receiveInbound(1, Date.now() - 20_000)
    const result = await runJob('wamid.1')
    expect(result.body).toMatchObject({ success: true, handoff: false })
    expect(mocks.scheduleHandoffAlert).not.toHaveBeenCalled()
  })
})

// =============================================================================
// Áudio do contato
// =============================================================================

describe('POST /api/ai/respond — áudio do contato', () => {
  let sttCalls = 0

  /** Meta e OpenRouter simulados; `stt` decide a resposta da transcrição */
  function stubNetwork(stt: () => Response, mediaStatus = 200) {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('https://graph.facebook.com/')) {
        return new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/x', mime_type: 'audio/ogg; codecs=opus' }), { status: mediaStatus })
      }
      if (url.includes('openrouter.ai')) {
        sttCalls++
        return stt()
      }
      return new Response(new Uint8Array([1, 2, 3]))
    }))
  }

  async function receiveAudio(i: number, at: number) {
    const message = addInbound(i, '[audio]')
    message.message_type = 'audio'
    message.media_url = `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${1000 + i}`
    await markLatestInboundMessage(CONVERSATION_ID, `wamid.${i}`, 300, at)
  }

  const inboundSeenByAI = () =>
    mocks.processChatAgent.mock.calls[0][0].messages
      .filter((m: InboxMessage) => m.direction === 'inbound')
      .map((m: InboxMessage) => m.content)

  beforeEach(() => {
    fakeRedis.clear()
    dbMessages = []
    outboundCounter = 0
    sttCalls = 0
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const realSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, Math.min(ms ?? 0, 5))) as typeof setTimeout)

    mocks.supabase.current = createFakeSupabase({ tables: { ai_agents: () => ({ data: agent, error: null }) } })
    mocks.getConversation.mockReset().mockResolvedValue(conversation)
    mocks.listMessages.mockReset().mockImplementation(async () => ({ messages: [...dbMessages], hasMore: false }))
    mocks.createMessage.mockReset().mockImplementation(async (dto: Partial<InboxMessage>) => {
      const message = { id: `out-${++outboundCounter}`, created_at: new Date().toISOString(), ...dto } as InboxMessage
      dbMessages.push(message)
      return message
    })
    mocks.updateMessageContent.mockReset().mockImplementation(async (id: string, update: Partial<InboxMessage>) => {
      dbMessages = dbMessages.map((m) => (m.id === id ? { ...m, ...update } : m))
    })
    mocks.updateConversation.mockReset().mockResolvedValue(conversation)
    mocks.processChatAgent.mockReset().mockResolvedValue({
      success: true,
      response: { message: 'Claro! Te explico.', sentiment: 'neutral', shouldHandoff: false },
      latencyMs: 1,
    })
    mocks.sendWhatsAppMessage.mockReset().mockResolvedValue({ success: true, messageId: 'wamid.out' })
    mocks.sendTypingIndicator.mockReset().mockResolvedValue({ success: true })
    mocks.dispatchAIRespondJob.mockReset().mockResolvedValue(true)
    mocks.applyInboundOptOut.mockReset().mockResolvedValue({ phone: conversation.phone, suppressed: true, contactsUpdated: 1 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('texto + 2 áudios em sequência → IA recebe tudo junto como texto e sai UMA resposta', async () => {
    stubNetwork(() => new Response(JSON.stringify({ text: 'qual o endereço?' })))
    const base = Date.now() - 20_000
    await receiveInbound(1, base)
    await receiveAudio(2, base + 400)
    await receiveAudio(3, base + 800)

    const results = await Promise.all([3, 1, 2].map((i) => runJob(`wamid.${i}`)))

    expect(results.filter((r) => r.body.success === true)).toHaveLength(1)
    expect(inboundSeenByAI()).toEqual(['oi', '🎤 [áudio transcrito] qual o endereço?', '🎤 [áudio transcrito] qual o endereço?'])
    expect(dbMessages[1].content).toBe('🎤 [áudio transcrito] qual o endereço?') // aparece no inbox
    expect(mocks.processChatAgent).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
    expect(sttCalls).toBe(2)
  })

  it('a transcrição nunca é enviada ao contato, mesmo se a IA repetir o que ouviu', async () => {
    const spoken = 'Oi, eu queria saber onde fica e se dá para visitar'
    stubNetwork(() => new Response(JSON.stringify({ text: spoken })))
    mocks.processChatAgent.mockResolvedValue({
      success: true,
      response: { message: `🎤 [áudio transcrito] ${spoken}\n\nFica na Lapa.`, sentiment: 'neutral', shouldHandoff: false },
      latencyMs: 1,
    })
    await receiveAudio(1, Date.now() - 20_000)

    await runJob('wamid.1')

    expect(mocks.sendWhatsAppMessage.mock.calls.map(([m]) => m.text)).toEqual(['Fica na Lapa.'])
  })

  it.each([
    ['atendente assumiu', { mode: 'human' }],
    ['automação pausada', { automation_paused_until: new Date(Date.now() + 3600_000).toISOString() }],
  ])('%s antes da resposta: transcreve só para o inbox, sem IA e sem enviar nada', async (_name, change) => {
    stubNetwork(() => new Response(JSON.stringify({ text: 'qual o endereço?' })))
    mocks.getConversation.mockResolvedValue({ ...conversation, ...change })
    await receiveAudio(1, Date.now() - DEBOUNCE_MS - 1000)

    const { body } = await runJob('wamid.1')

    expect(body.skipped).toBe(true)
    expect(dbMessages[0].content).toBe('🎤 [áudio transcrito] qual o endereço?')
    expect(mocks.processChatAgent).not.toHaveBeenCalled()
    expect(mocks.sendWhatsAppMessage).not.toHaveBeenCalled()
    expect(mocks.createMessage).not.toHaveBeenCalled()
  })

  const REMOVED = 'Entendido. Removi seu contato e você não recebe mais mensagens nossas. Desculpa o incômodo!'
  const replyWith = (message: string) =>
    mocks.processChatAgent.mockResolvedValue({ success: true, response: { message, sentiment: 'neutral', shouldHandoff: false }, latencyMs: 1 })

  it('pedido de saída em áudio: quando a IA confirma a remoção, a saída é gravada antes do envio', async () => {
    stubNetwork(() => new Response(JSON.stringify({ text: 'eu já cancelei você, para de me procurar' })))
    replyWith(REMOVED)
    await receiveAudio(1, Date.now() - DEBOUNCE_MS - 1000)

    await runJob('wamid.1')

    expect(mocks.applyInboundOptOut).toHaveBeenCalledTimes(1)
    expect(mocks.applyInboundOptOut.mock.calls[0][0]).toMatchObject({ phoneRaw: conversation.phone, source: 'ai_confirmed_removal' })
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
    expect(mocks.applyInboundOptOut.mock.invocationCallOrder[0]).toBeLessThan(mocks.sendWhatsAppMessage.mock.invocationCallOrder[0])
  })

  it('falha ao gravar a saída não impede a resposta', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    replyWith(REMOVED)
    mocks.applyInboundOptOut.mockResolvedValue({ phone: conversation.phone, suppressed: false, contactsUpdated: 0 })
    await receiveInbound(1, Date.now() - DEBOUNCE_MS - 1000)
    expect((await runJob('wamid.1')).body.success).toBe(true)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
  })

  it.each(['Se preferir, é só dizer que eu removo seu contato.', 'Vou registrar aqui pra você não receber mais contato sobre isso.'])(
    'IA não confirmou a remoção: não grava saída (%s)',
    async (message) => {
      replyWith(message)
      await receiveInbound(1, Date.now() - DEBOUNCE_MS - 1000)
      await runJob('wamid.1')
      expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
      expect(mocks.applyInboundOptOut).not.toHaveBeenCalled()
    }
  )

  it('job reentregue e áudio repetido na fila: não transcreve nem responde de novo', async () => {
    stubNetwork(() => new Response(JSON.stringify({ text: 'oi' })))
    await receiveAudio(1, Date.now() - 20_000)

    expect((await runJob('wamid.1')).body.success).toBe(true)
    expect((await runJob('wamid.1')).body.deduplicated).toBe(true)
    fakeRedis.clear() // pior caso: Redis perdeu os marcadores
    expect((await runJob('wamid.1')).body.skipped).toBe(true)

    expect(sttCalls).toBe(1)
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['transcrição fora do ar', () => new Response('erro interno', { status: 500 }), 200],
    ['mídia expirada', () => new Response('{}'), 400],
    ['áudio sem fala', () => new Response(JSON.stringify({ text: '' })), 200],
  ])('%s: segue como antes ("[audio]"), UMA resposta da IA, sem erro nem handoff', async (_name, stt, mediaStatus) => {
    stubNetwork(stt, mediaStatus)
    await receiveAudio(1, Date.now() - 20_000)

    const result = await runJob('wamid.1')

    expect(result.body.success).toBe(true)
    expect(inboundSeenByAI()).toEqual(['[audio]'])
    expect(mocks.sendWhatsAppMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendWhatsAppMessage.mock.calls[0][0].text).toBe('Claro! Te explico.')
    expect(mocks.updateConversation).not.toHaveBeenCalled() // sem modo humano
  })
})
