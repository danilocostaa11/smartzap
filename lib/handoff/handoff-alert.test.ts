// @vitest-environment node
/**
 * Alerta de handoff: WhatsApp ao dono + webhook assinado do OpenBot.
 * Todas as chamadas externas são simuladas (nenhuma rede real).
 * Telefones, URLs e segredos abaixo são fictícios.
 */
import { createHmac } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { afterMock } = vi.hoisted(() => ({ afterMock: vi.fn() }))

vi.mock('next/server', () => ({ after: afterMock }))
const redisMock = vi.hoisted(() => ({ values: new Map<string, string>(), set: vi.fn(), get: vi.fn(), del: vi.fn() }))
vi.mock('@/lib/redis', () => ({ redis: redisMock, isRedisConfigured: () => true }))
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => null }))
vi.mock('@/lib/inbox/inbox-db', () => ({
  inboxDb: { getConversation: vi.fn(), listMessages: vi.fn() },
}))
vi.mock('@/lib/whatsapp-send', () => ({ sendWhatsAppMessage: vi.fn() }))

import {
  claimHandoffAlert,
  buildFallbackSummary,
  buildHandoffAlertData,
  buildOpenBotWebhookBody,
  buildOwnerWhatsAppText,
  buildHandoffTemplateParams,
  decideHandoffAlertChannel,
  sanitizeTemplateParameter,
  handleHandoffAlertStatusFailure,
  extractFirstName,
  formatHandoffTime,
  redactPersonalData,
  resolveOrigin,
  scheduleHandoffAlert,
  sendHandoffAlert,
  signOpenBotWebhook,
  type HandoffAlertDeps,
  type HandoffAlertInput,
  type HandoffLeadContext,
} from './handoff-alert'
import { canonicalPhoneDigits, isHandoffAlertOwnerPhone } from './handoff-alert-config'

// =============================================================================
// Fixtures (fictícias)
// =============================================================================

const OWNER_PHONE = '5511900000001'
const LEAD_PHONE = '+5521988887777'
const LEAD_EMAIL = 'lead.ficticio@example.com'
const WEBHOOK_URL = 'https://openbot.example.test/hooks/handoff'
const WEBHOOK_SECRET = 'segredo-de-teste'
const APP_URL = 'https://painel.example.test/'
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333'
// 2026-12-04 13:05:00 UTC = 10:05 em São Paulo
const HANDOFF_AT = Date.UTC(2026, 11, 4, 13, 5, 0)

const input: HandoffAlertInput = {
  conversationId: CONVERSATION_ID,
  reason: 'Quer falar sobre preço',
  summary: 'Lead quer visitar o lote no sábado.',
  handoffAt: HANDOFF_AT,
  source: 'ai-respond',
}

const context: HandoffLeadContext = {
  contactName: 'Maria Souza',
  leadPhone: LEAD_PHONE,
  origin: 'Anúncio: Lotes à beira do lago',
  recentInboundTexts: ['oi', 'quero saber o preço'],
}

const ENV_KEYS = [
  'HANDOFF_ALERT_ENABLED',
  'HANDOFF_ALERT_WHATSAPP_TO',
  'HANDOFF_ALERT_APP_URL',
  'HANDOFF_ALERT_LABEL',
  'OPENBOT_HANDOFF_WEBHOOK_URL',
  'OPENBOT_HANDOFF_WEBHOOK_SECRET',
  'HANDOFF_ALERT_TEMPLATE_ENABLED', 'HANDOFF_ALERT_TEMPLATE_NAME', 'HANDOFF_ALERT_TEMPLATE_LANG', 'HANDOFF_ALERT_WINDOW_HOURS',
] as const

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, values)
}

const fullEnv = {
  HANDOFF_ALERT_ENABLED: 'true',
  HANDOFF_ALERT_WHATSAPP_TO: OWNER_PHONE,
  HANDOFF_ALERT_APP_URL: APP_URL,
  OPENBOT_HANDOFF_WEBHOOK_URL: WEBHOOK_URL,
  OPENBOT_HANDOFF_WEBHOOK_SECRET: WEBHOOK_SECRET,
}

function makeDeps(overrides: Partial<HandoffAlertDeps> = {}) {
  const deps = {
    loadContext: vi.fn(async () => context),
    sendWhatsApp: vi.fn(async () => ({ success: true, messageId: 'wamid.ok' })),
    fetch: vi.fn(async () => new Response(null, { status: 202 })),
    claim: vi.fn(async () => true),
    sleep: vi.fn(async () => {}),
    now: vi.fn(() => HANDOFF_AT + 1500),
    isOwnerWindowOpen: vi.fn(async () => true),
    ...overrides,
  }
  return deps
}

function webhookCall(deps: ReturnType<typeof makeDeps>, index = 0) {
  const [url, init] = deps.fetch.mock.calls[index] as unknown as [string, RequestInit]
  return { url, headers: init.headers as Record<string, string>, body: init.body as string }
}

const SAVED_ENV = { ...process.env }

beforeEach(() => {
  setEnv({})
  afterMock.mockReset()
  redisMock.values.clear()
  redisMock.set.mockImplementation(async (key: string, value: string, options?: { nx?: boolean }) => {
    if (options?.nx && redisMock.values.has(key)) return null
    redisMock.values.set(key, value)
    return 'OK'
  })
  redisMock.get.mockImplementation(async (key: string) => redisMock.values.get(key) || null)
  redisMock.del.mockImplementation(async (key: string) => redisMock.values.delete(key))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  process.env = { ...SAVED_ENV }
  vi.restoreAllMocks()
})

// =============================================================================
// Assinatura
// =============================================================================

describe('signOpenBotWebhook', () => {
  it('confere com HMAC-SHA256 calculado à parte sobre "<timestamp>.<delivery-id>.<corpo>"', () => {
    const body = '{"type":"terranoa.lead.handoff"}'
    const expected = createHmac('sha256', WEBHOOK_SECRET)
      .update(`1700000000.handoff-abc-123.${body}`)
      .digest('hex')

    expect(signOpenBotWebhook(WEBHOOK_SECRET, 1700000000, 'handoff-abc-123', body)).toBe(`sha256=${expected}`)
    expect(signOpenBotWebhook(WEBHOOK_SECRET, '1700000000', 'handoff-abc-123', body)).toBe(`sha256=${expected}`)
    expect(signOpenBotWebhook('outro-segredo', 1700000000, 'handoff-abc-123', body)).not.toBe(`sha256=${expected}`)
  })

  it('o POST enviado tem cabeçalhos e assinatura válidos sobre o corpo exato', async () => {
    setEnv(fullEnv)
    const deps = makeDeps()

    await sendHandoffAlert(input, deps)

    expect(deps.fetch).toHaveBeenCalledTimes(1)
    const { url, headers, body } = webhookCall(deps)
    expect(url).toBe(WEBHOOK_URL)
    expect(headers['content-type']).toBe('application/json')
    expect(headers['x-openbot-timestamp']).toBe(String(Math.floor((HANDOFF_AT + 1500) / 1000)))
    expect(headers['x-openbot-delivery-id']).toBe(`handoff-${CONVERSATION_ID}-${HANDOFF_AT}`)

    const expected = createHmac('sha256', WEBHOOK_SECRET)
      .update(`${headers['x-openbot-timestamp']}.${headers['x-openbot-delivery-id']}.${body}`)
      .digest('hex')
    expect(headers['x-openbot-signature']).toBe(`sha256=${expected}`)
  })
})

// =============================================================================
// Corpo do webhook
// =============================================================================

describe('corpo do webhook', () => {
  it('tem o formato exato e só o primeiro nome', async () => {
    setEnv(fullEnv)
    const deps = makeDeps()
    await sendHandoffAlert(input, deps)

    const parsed = JSON.parse(webhookCall(deps).body)
    expect(parsed).toEqual({
      type: 'terranoa.lead.handoff',
      occurredAt: new Date(HANDOFF_AT).toISOString(),
      data: {
        nome: 'Maria',
        origem: 'Anúncio: Lotes à beira do lago',
        horario: '04/12 10:05',
        resumo: 'Lead quer visitar o lote no sábado.',
        motivo: 'Quer falar sobre preço',
        link_conversa: `https://painel.example.test/inbox/${CONVERSATION_ID}`,
      },
    })
    expect(Object.keys(parsed.data)).toEqual(['nome', 'origem', 'horario', 'resumo', 'motivo', 'link_conversa'])
  })

  it('não contém telefone nem e-mail do lead, mesmo se a IA citar no resumo/motivo', async () => {
    setEnv(fullEnv)
    const deps = makeDeps({
      loadContext: vi.fn(async () => ({ ...context, contactName: 'Maria Souza' })),
    })
    await sendHandoffAlert(
      {
        ...input,
        reason: `Pediu contato em ${LEAD_EMAIL}`,
        summary: `Disse que o número é (21) 98888-7777 / ${LEAD_PHONE}, e-mail ${LEAD_EMAIL}, CPF 123.456.789-09`,
      },
      deps
    )

    const { body } = webhookCall(deps)
    const digits = body.replace(/\D/g, '')
    expect(body).not.toContain(LEAD_EMAIL)
    expect(body).not.toMatch(/@/)
    expect(digits).not.toContain('988887777')
    expect(digits).not.toContain('12345678909')
    expect(body).not.toContain('Souza')
    expect(body).not.toMatch(/telefone"\s*:/i)
    expect(body).not.toMatch(/"(phone|email|telefone)"/)
    expect(body).toContain('[telefone]')
    expect(body).toContain('[e-mail]')
  })

  it('sem APP_URL → link_conversa null', () => {
    const data = buildHandoffAlertData(input, context, { label: 'Terranoá', appUrl: null })
    expect(buildOpenBotWebhookBody(data).data.link_conversa).toBeNull()
  })
})

// =============================================================================
// Texto do WhatsApp
// =============================================================================

describe('texto do WhatsApp para o dono', () => {
  it('com todos os campos', () => {
    const data = buildHandoffAlertData(input, context, { label: 'Terranoá', appUrl: 'https://painel.example.test' })
    expect(buildOwnerWhatsAppText(data)).toBe(
      [
        '🔔 Terranoá: lead para atendimento humano',
        '',
        'Nome: Maria',
        'Telefone: +55 21 98888 7777',
        `Chamar no WhatsApp: https://wa.me/5521988887777?text=${encodeURIComponent('Oi, Maria, tudo bem? Aqui é do time de corretores do Terranoá, na Lapa. A Lia, nossa assistente virtual, me passou a sua conversa. Posso te ajudar por aqui?')}`,
        'Origem: Anúncio: Lotes à beira do lago',
        'Horário: 04/12 10:05',
        'Motivo: Quer falar sobre preço',
        'Resumo: Lead quer visitar o lote no sábado.',
        '',
        `Abrir conversa: https://painel.example.test/inbox/${CONVERSATION_ID}`,
      ].join('\n')
    )
  })

  it('sem campos opcionais: omite linhas vazias, usa "sem nome", "WhatsApp" e resumo das últimas mensagens', () => {
    const data = buildHandoffAlertData(
      { ...input, reason: null, summary: '   ' },
      { contactName: null, leadPhone: null, origin: '', recentInboundTexts: ['oi', '', 'quero saber o preço'] },
      { label: 'Operação X', appUrl: null }
    )
    const text = buildOwnerWhatsAppText(data)
    expect(text).toBe(
      [
        '🔔 Operação X: lead para atendimento humano',
        '',
        'Nome: sem nome',
        'Origem: WhatsApp',
        'Horário: 04/12 10:05',
        'Resumo: oi / quero saber o preço',
      ].join('\n')
    )
    expect(text).not.toContain('Telefone:')
    expect(text).not.toContain('Motivo:')
    expect(text).not.toContain('Abrir conversa')
  })

  it('label padrão é Terranoá e o WhatsApp vai como texto livre (sem template) para o número do dono', async () => {
    setEnv(fullEnv)
    const deps = makeDeps()
    await sendHandoffAlert(input, deps)

    expect(deps.sendWhatsApp).toHaveBeenCalledTimes(1)
    const [options] = deps.sendWhatsApp.mock.calls[0] as unknown as [Record<string, unknown>]
    expect(options.to).toBe(OWNER_PHONE)
    expect(options.type).toBe('text')
    expect(options.templateName).toBeUndefined()
    expect(String(options.text)).toMatch(/^🔔 Terranoá: lead para atendimento humano/)
  })
})

// =============================================================================
// Independência e robustez
// =============================================================================

describe('falhas são independentes e nada lança', () => {
  beforeEach(() => setEnv(fullEnv))

  it('webhook lança → WhatsApp é enviado mesmo assim', async () => {
    const deps = makeDeps({ fetch: vi.fn(async () => { throw new Error('ECONNREFUSED') }) })
    const result = await sendHandoffAlert(input, deps)
    expect(result).toMatchObject({ whatsapp: 'sent-text', webhook: 'failed' })
    expect(deps.sendWhatsApp).toHaveBeenCalledTimes(1)
  })

  it('webhook 503 duas vezes → tenta 1 vez de novo (mesmo delivery-id, nova assinatura) e desiste', async () => {
    let clock = HANDOFF_AT
    const deps = makeDeps({
      fetch: vi.fn(async () => new Response(null, { status: 503 })),
      now: vi.fn(() => (clock += 2000)),
    })
    const result = await sendHandoffAlert(input, deps)

    expect(deps.fetch).toHaveBeenCalledTimes(2)
    expect(deps.sleep).toHaveBeenCalledWith(1000)
    const first = webhookCall(deps, 0)
    const second = webhookCall(deps, 1)
    expect(second.headers['x-openbot-delivery-id']).toBe(first.headers['x-openbot-delivery-id'])
    expect(second.body).toBe(first.body)
    expect(second.headers['x-openbot-timestamp']).not.toBe(first.headers['x-openbot-timestamp'])
    expect(second.headers['x-openbot-signature']).not.toBe(first.headers['x-openbot-signature'])
    expect(result).toMatchObject({ whatsapp: 'sent-text', webhook: 'failed' })
  })

  it('webhook 503 e depois 202 → sucesso', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
    const deps = makeDeps({ fetch })
    const result = await sendHandoffAlert(input, deps)
    expect(result.webhook).toBe('sent')
  })

  it('webhook 200 (duplicado) é ok; 500 é erro sem retry', async () => {
    const ok = await sendHandoffAlert(input, makeDeps({ fetch: vi.fn(async () => new Response(null, { status: 200 })) }))
    expect(ok.webhook).toBe('sent')

    const deps = makeDeps({ fetch: vi.fn(async () => new Response(null, { status: 500 })) })
    const failed = await sendHandoffAlert(input, deps)
    expect(deps.fetch).toHaveBeenCalledTimes(1)
    expect(failed).toMatchObject({ whatsapp: 'sent-text', webhook: 'failed' })
    expect(console.error).toHaveBeenCalled()
  })

  it('WhatsApp lança → webhook é enviado mesmo assim', async () => {
    const deps = makeDeps({ sendWhatsApp: vi.fn(async () => { throw new Error('boom') }) })
    const result = await sendHandoffAlert(input, deps)
    expect(result).toMatchObject({ whatsapp: 'failed', webhook: 'sent' })
    expect(deps.fetch).toHaveBeenCalledTimes(1)
  })

  it('Meta recusa por janela 131047 síncrona → envia template uma vez quando habilitado', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_TEMPLATE_ENABLED: 'true' })
    const deps = makeDeps({
      sendWhatsApp: vi.fn().mockResolvedValueOnce({ success: false, details: { error: { code: 131047 } } }).mockResolvedValueOnce({ success: true }),
    })
    const result = await sendHandoffAlert(input, deps)
    expect(result).toMatchObject({ whatsapp: 'sent-template', webhook: 'sent' })
    expect(deps.sendWhatsApp).toHaveBeenCalledTimes(2)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('janela de 24 h'))
  })

  it('falha ao carregar a conversa → envia com dados mínimos', async () => {
    const deps = makeDeps({ loadContext: vi.fn(async () => { throw new Error('db fora') }) })
    const result = await sendHandoffAlert(input, deps)
    expect(result).toMatchObject({ whatsapp: 'sent-text', webhook: 'sent' })
    const body = JSON.parse(webhookCall(deps).body)
    expect(body.data.nome).toBe('sem nome')
    expect(body.data.origem).toBe('WhatsApp')
  })

  it('handoff duplicado (dedup) → nenhuma chamada', async () => {
    const deps = makeDeps({ claim: vi.fn(async () => false) })
    const result = await sendHandoffAlert(input, deps)
    expect(result.status).toBe('duplicate')
    expect(deps.sendWhatsApp).not.toHaveBeenCalled()
    expect(deps.fetch).not.toHaveBeenCalled()
  })

  it('timeout do WhatsApp não trava: resolve em ~8 s e o webhook segue', async () => {
    vi.useFakeTimers()
    try {
      const deps = makeDeps({ sendWhatsApp: vi.fn(() => new Promise<never>(() => {})) })
      const promise = sendHandoffAlert(input, deps)
      await vi.advanceTimersByTimeAsync(8_001)
      const result = await promise
      expect(result).toMatchObject({ whatsapp: 'failed', webhook: 'sent' })
    } finally {
      vi.useRealTimers()
    }
  })
})

// =============================================================================
// Desligado / configuração parcial
// =============================================================================

describe('configuração', () => {
  it('HANDOFF_ALERT_ENABLED ausente → nenhuma chamada (nem agenda)', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_ENABLED: undefined as unknown as string })
    delete process.env.HANDOFF_ALERT_ENABLED
    const deps = makeDeps()

    const result = await sendHandoffAlert(input, deps)
    scheduleHandoffAlert(input)

    expect(result.status).toBe('disabled')
    expect(afterMock).not.toHaveBeenCalled()
    for (const fn of [deps.loadContext, deps.sendWhatsApp, deps.fetch, deps.claim]) {
      expect(fn).not.toHaveBeenCalled()
    }
  })

  it('HANDOFF_ALERT_ENABLED diferente de "true" → desligado', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_ENABLED: '1' })
    const deps = makeDeps()
    expect((await sendHandoffAlert(input, deps)).status).toBe('disabled')
    expect(deps.fetch).not.toHaveBeenCalled()
  })

  it('sem número do dono → só webhook; sem URL/segredo → só WhatsApp', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_WHATSAPP_TO: '' })
    const onlyWebhook = makeDeps()
    expect(await sendHandoffAlert(input, onlyWebhook)).toMatchObject({ whatsapp: 'skipped', webhook: 'sent' })
    expect(onlyWebhook.sendWhatsApp).not.toHaveBeenCalled()

    setEnv({ ...fullEnv, OPENBOT_HANDOFF_WEBHOOK_SECRET: '' })
    const onlyWhatsApp = makeDeps()
    expect(await sendHandoffAlert(input, onlyWhatsApp)).toMatchObject({ whatsapp: 'sent-text', webhook: 'skipped' })
    expect(onlyWhatsApp.fetch).not.toHaveBeenCalled()
  })

  it('scheduleHandoffAlert usa after() e não lança, mesmo se after() lançar', () => {
    setEnv({ HANDOFF_ALERT_ENABLED: 'true' })
    scheduleHandoffAlert(input)
    expect(afterMock).toHaveBeenCalledTimes(1)

    afterMock.mockImplementationOnce(() => {
      throw new Error('after() fora de request')
    })
    expect(() => scheduleHandoffAlert(input)).not.toThrow()
  })
})

// =============================================================================
// Helpers
// =============================================================================

describe('helpers', () => {
  it('extractFirstName', () => {
    expect(extractFirstName('  Maria   Souza ')).toBe('Maria')
    expect(extractFirstName('')).toBe('sem nome')
    expect(extractFirstName(null)).toBe('sem nome')
    expect(extractFirstName('+55 21 98888-7777')).toBe('sem nome')
  })

  it('formatHandoffTime usa America/Sao_Paulo e dd/mm HH:mm', () => {
    expect(formatHandoffTime(Date.UTC(2026, 0, 2, 2, 7))).toBe('01/01 23:07')
    expect(formatHandoffTime(HANDOFF_AT)).toBe('04/12 10:05')
  })

  it('buildFallbackSummary limita a ~300 caracteres', () => {
    const summary = buildFallbackSummary(['a'.repeat(250), 'b'.repeat(250)])
    expect(summary.length).toBeLessThanOrEqual(300)
    expect(summary.endsWith('…')).toBe(true)
    expect(buildFallbackSummary([])).toBe('')
  })

  it('redactPersonalData', () => {
    expect(redactPersonalData(`fale em ${LEAD_EMAIL} ou 21 98888-7777`)).toBe('fale em [e-mail] ou [telefone]')
    expect(redactPersonalData('quer 2 lotes de 300 m²')).toBe('quer 2 lotes de 300 m²')
  })

  it('resolveOrigin: referral > campanha > campo personalizado > tags > WhatsApp', () => {
    expect(resolveOrigin({ referral: { source_type: 'ad', headline: 'Lotes no lago' }, campaignName: 'X' })).toBe(
      'Anúncio: Lotes no lago'
    )
    expect(resolveOrigin({ referral: { source_type: 'ad', source_id: '120000000001' } })).toBe('Anúncio (ID 120000000001)')
    expect(resolveOrigin({ campaignName: 'Black Friday', tags: ['vip'] })).toBe('Campanha: Black Friday')
    expect(resolveOrigin({ customFields: { origem: 'Instagram' }, tags: ['vip'] })).toBe('Instagram')
    expect(resolveOrigin({ tags: ['vip', 'lago'] })).toBe('Tags: vip, lago')
    expect(resolveOrigin({})).toBe('WhatsApp')
  })

  it('número do dono: compara só dígitos e tolera o nono dígito BR', () => {
    setEnv({ HANDOFF_ALERT_ENABLED: 'true', HANDOFF_ALERT_WHATSAPP_TO: OWNER_PHONE })
    expect(isHandoffAlertOwnerPhone('+55 11 90000-0001')).toBe(true)
    expect(isHandoffAlertOwnerPhone('5511900000001')).toBe(true)
    expect(isHandoffAlertOwnerPhone(LEAD_PHONE)).toBe(false)
    expect(canonicalPhoneDigits('551188887777')).toBe('5511988887777')

    setEnv({ HANDOFF_ALERT_WHATSAPP_TO: OWNER_PHONE })
    expect(isHandoffAlertOwnerPhone(OWNER_PHONE)).toBe(false)
  })
})

// =============================================================================
// Ajustes da revisão (privacidade / robustez)
// =============================================================================

describe('revisão: privacidade e robustez', () => {
  it('redação cobre outros formatos de telefone, documento e e-mail', () => {
    for (const raw of [
      'fixo 3333-4444',
      'cel 11/98765/4321',
      'RG 12.345.678-X',
      'cpf 123,456,789-09',
      'email joao @ example.com',
      'email joão@example.com',
    ]) {
      const out = redactPersonalData(raw)
      expect(out.replace(/\D/g, '').length, raw).toBeLessThan(4)
      expect(out, raw).not.toMatch(/@/)
    }
  })

  it('nome com e-mail/documento vira "sem nome"; nomes compostos com acento/hífen passam', () => {
    expect(extractFirstName('maria.silva@example.com')).toBe('sem nome')
    expect(extractFirstName('CPF:123.456.789-09')).toBe('sem nome')
    expect(extractFirstName('João Pedro')).toBe('João')
    expect(extractFirstName('Anne-Marie')).toBe('Anne-Marie')
  })

  it('origem no webhook: mascara telefone mas preserva o ID do anúncio', () => {
    const base = buildHandoffAlertData(input, context, { label: 'T', appUrl: null })
    expect(buildOpenBotWebhookBody({ ...base, origin: 'Anúncio (ID 120000000001)' }).data.origem).toBe(
      'Anúncio (ID 120000000001)'
    )
    expect(buildOpenBotWebhookBody({ ...base, origin: 'indicação 21 98888-7777' }).data.origem).toBe(
      'indicação [telefone]'
    )
  })

  it('resumo do webhook é mascarado antes de truncar (telefone no limite não vaza pela metade)', () => {
    const summary = `${'x'.repeat(690)} 21 98888-7777`
    const data = buildHandoffAlertData({ ...input, summary }, context, { label: 'T', appUrl: null })
    expect(data.summaryForWebhook).toContain('[telefon')
    expect(data.summaryForWebhook.replace(/\D/g, '')).toBe('')
  })

  it('fetch do webhook não segue redirect', async () => {
    setEnv(fullEnv)
    const deps = makeDeps()
    await sendHandoffAlert(input, deps)
    const [, init] = deps.fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.redirect).toBe('error')
  })

  it('claimHandoffAlert (sem Redis): primeira chamada reserva, segunda na janela é duplicada', async () => {
    const id = `conv-claim-${Date.now()}`
    expect(await claimHandoffAlert(id)).toBe(true)
    expect(await claimHandoffAlert(id)).toBe(false)
    expect(await claimHandoffAlert(`${id}-outra`)).toBe(true)
  })

  it('after() indisponível → a tarefa roda em background mesmo assim (sem lançar)', async () => {
    setEnv({
      HANDOFF_ALERT_ENABLED: 'true',
      OPENBOT_HANDOFF_WEBHOOK_URL: WEBHOOK_URL,
      OPENBOT_HANDOFF_WEBHOOK_SECRET: WEBHOOK_SECRET,
    })
    const fetchSpy = vi.fn(async () => new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetchSpy)
    afterMock.mockImplementationOnce(() => {
      throw new Error('after() fora de request')
    })
    try {
      expect(() => scheduleHandoffAlert({ ...input, conversationId: `conv-bg-${Date.now()}` })).not.toThrow()
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
    } finally {
      vi.unstubAllGlobals()
    }
  })
})


describe('canal de template e fallback', () => {
  it('decide texto/template para janela aberta, fechada, incerta e template desligado', () => {
    expect(decideHandoffAlertChannel(true, true)).toBe('text')
    expect(decideHandoffAlertChannel(false, true)).toBe('template')
    expect(decideHandoffAlertChannel(null, true)).toBe('text')
    expect(decideHandoffAlertChannel(null, false)).toBe('text')
    expect(decideHandoffAlertChannel(false, false)).toBe('text')
  })

  it('saneia parâmetros e monta seis valores no body e botão URL índice zero', () => {
    expect(sanitizeTemplateParameter('a\nb\tc     d')).toBe('a b c    d')
    expect(sanitizeTemplateParameter('')).toBe('—')
    expect(sanitizeTemplateParameter('x'.repeat(400), 300)).toHaveLength(300)
    const built = buildHandoffTemplateParams(buildHandoffAlertData(input, context, { label: 'L', appUrl: APP_URL }))
    expect(built.body).toHaveLength(6)
    expect(built.button).toHaveLength(1)
    expect(built.button[0]).toBe(CONVERSATION_ID)
  })

  it('falha assíncrona 131047 consome wamid uma vez; desconhecido e repetido não reenviam', async () => {
    const key = 'handoff-alert:template-fallback:wamid.fake'
    redisMock.values.set(key, JSON.stringify({ to: OWNER_PHONE, params: { body: ['—'], button: ['id'] }, templateName: 'template_teste', language: 'pt_BR' }))
    const { sendWhatsAppMessage } = await import('@/lib/whatsapp-send')
    vi.mocked(sendWhatsAppMessage).mockResolvedValue({ success: true })
    expect(await handleHandoffAlertStatusFailure('wamid.fake', 131047)).toBe(true)
    expect(await handleHandoffAlertStatusFailure('wamid.fake', 131047)).toBe(false)
    expect(await handleHandoffAlertStatusFailure('wamid.unknown', 131047)).toBe(false)
    expect(sendWhatsAppMessage).toHaveBeenCalledTimes(1)
  })

  it('usa template em janela fechada/incerta e texto com outros erros síncronos', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_TEMPLATE_ENABLED: 'true' })
    const closed = makeDeps({ isOwnerWindowOpen: vi.fn(async () => false) })
    expect((await sendHandoffAlert(input, closed)).whatsapp).toBe('sent-template')
    expect(closed.sendWhatsApp).toHaveBeenCalledTimes(1)
    const uncertain = makeDeps({ isOwnerWindowOpen: vi.fn(async () => null) })
    expect((await sendHandoffAlert(input, uncertain)).whatsapp).toBe('sent-text')
    expect(uncertain.sendWhatsApp).toHaveBeenCalledWith(expect.objectContaining({ type: 'text' }))
    const otherFailure = makeDeps({ sendWhatsApp: vi.fn(async () => ({ success: false, details: { error: { code: 999 } } })) })
    expect((await sendHandoffAlert(input, otherFailure)).whatsapp).toBe('failed')
    expect(otherFailure.sendWhatsApp).toHaveBeenCalledTimes(1)
  })
})

describe('template ligado não tira o aviso livre', () => {
  it('janela incerta + texto recusado por 131047 → cai no template', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_TEMPLATE_ENABLED: 'true' })
    const deps = makeDeps({
      isOwnerWindowOpen: vi.fn(async () => null),
      sendWhatsApp: vi.fn().mockResolvedValueOnce({ success: false, details: { error: { code: 131047 } } }).mockResolvedValueOnce({ success: true }),
    })
    expect((await sendHandoffAlert(input, deps)).whatsapp).toBe('sent-template')
    expect(vi.mocked(deps.sendWhatsApp).mock.calls.map((c) => (c[0] as { type: string }).type)).toEqual(['text', 'template'])
  })

  it('janela fechada + template recusado (131042, sem pagamento) → tenta texto livre uma vez', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_TEMPLATE_ENABLED: 'true' })
    const deps = makeDeps({
      isOwnerWindowOpen: vi.fn(async () => false),
      sendWhatsApp: vi.fn().mockResolvedValueOnce({ success: false, details: { error: { code: 131042 } } }).mockResolvedValueOnce({ success: true }),
    })
    expect((await sendHandoffAlert(input, deps)).whatsapp).toBe('sent-text')
    expect(vi.mocked(deps.sendWhatsApp).mock.calls.map((c) => (c[0] as { type: string }).type)).toEqual(['template', 'text'])
  })

  it('janela fechada + template lança erro → tenta texto; se o texto também falha, só 2 envios', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_TEMPLATE_ENABLED: 'true' })
    const deps = makeDeps({
      isOwnerWindowOpen: vi.fn(async () => false),
      sendWhatsApp: vi.fn().mockRejectedValueOnce(new Error('rede')).mockResolvedValueOnce({ success: false, details: { error: { code: 131047 } } }),
    })
    expect((await sendHandoffAlert(input, deps)).whatsapp).toBe('failed')
    expect(deps.sendWhatsApp).toHaveBeenCalledTimes(2)
  })

  it('janela aberta + template ligado → só texto livre, sem template', async () => {
    setEnv({ ...fullEnv, HANDOFF_ALERT_TEMPLATE_ENABLED: 'true' })
    const deps = makeDeps({ isOwnerWindowOpen: vi.fn(async () => true) })
    expect((await sendHandoffAlert(input, deps)).whatsapp).toBe('sent-text')
    expect(deps.sendWhatsApp).toHaveBeenCalledTimes(1)
    expect(deps.sendWhatsApp).toHaveBeenCalledWith(expect.objectContaining({ type: 'text' }))
  })
})

describe('buildLeadWhatsAppLink (link wa.me com mensagem pronta)', () => {
  it('com nome: saudação personalizada, só dígitos com 55', async () => {
    const { buildLeadWhatsAppLink } = await import('./handoff-alert')
    const link = buildLeadWhatsAppLink('+55 (11) 90000-0000', 'Ana', 'Terranoá')!
    expect(link.startsWith('https://wa.me/5511900000000?text=')).toBe(true)
    const text = decodeURIComponent(link.split('?text=')[1])
    expect(text).toBe('Oi, Ana, tudo bem? Aqui é do time de corretores do Terranoá, na Lapa. A Lia, nossa assistente virtual, me passou a sua conversa. Posso te ajudar por aqui?')
  })
  it('sem nome: começa em "Oi, tudo bem?"', async () => {
    const { buildLeadWhatsAppLink } = await import('./handoff-alert')
    const text = decodeURIComponent(buildLeadWhatsAppLink('11900000000', 'sem nome')!.split('?text=')[1])
    expect(text.startsWith('Oi, tudo bem? Aqui é do time')).toBe(true)
    expect(buildLeadWhatsAppLink('11900000000', 'sem nome')!.startsWith('https://wa.me/5511900000000?')).toBe(true)
  })
  it('telefone ausente ou inválido: sem link', async () => {
    const { buildLeadWhatsAppLink } = await import('./handoff-alert')
    expect(buildLeadWhatsAppLink(null, 'Ana')).toBeNull()
    expect(buildLeadWhatsAppLink('123', 'Ana')).toBeNull()
  })
  it('texto do aviso traz a linha "Chamar no WhatsApp" e o webhook não traz o link', async () => {
    const m = await import('./handoff-alert')
    const data = m.buildHandoffAlertData(
      { conversationId: 'c1', reason: 'r', summary: 's', handoffAt: 0, source: 'ai-respond' },
      { contactName: 'Ana Souza', leadPhone: '+55 11 90000-0000', origin: 'Anúncio', recentInboundTexts: [] },
      { label: 'Terranoá', appUrl: 'https://exemplo.test' } as any
    )
    expect(m.buildOwnerWhatsAppText(data)).toContain('Chamar no WhatsApp: https://wa.me/5511900000000?text=')
    expect(JSON.stringify(m.buildOpenBotWebhookBody(data))).not.toContain('wa.me')
    expect(m.buildHandoffTemplateParams(data).body[1]).toContain('https://wa.me/5511900000000?text=')
  })
})
