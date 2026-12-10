/**
 * Alerta de handoff (IA → atendimento humano)
 *
 * Quando a IA passa um lead para atendimento humano, dispara — fora do caminho
 * crítico (após a resposta, via `after()` do Next) — duas ações independentes:
 *
 * 1. Aviso por WhatsApp (texto livre, SEM template) para o dono
 *    (`HANDOFF_ALERT_WHATSAPP_TO`), a partir do mesmo número que atende os leads.
 *    Se a Meta recusar (ex.: janela de 24 h fechada), só registra no log.
 * 2. POST assinado (HMAC-SHA256) para o webhook do OpenBot, SEM telefone,
 *    e-mail ou documento do lead.
 *
 * Garantias:
 * - Nada aqui lança erro para o fluxo de handoff (tudo é capturado e logado).
 * - A falha de um canal não impede o outro.
 * - Timeout de ~8 s por chamada externa.
 * - Deduplicação por conversa (janela de 2 min) para não avisar duas vezes o mesmo handoff.
 * - Sem `HANDOFF_ALERT_ENABLED=true`, nenhuma chamada é feita.
 *
 * Os logs nunca incluem telefone, nome ou conteúdo do lead — só o conversationId.
 */

import { createHmac } from 'node:crypto'
import { after } from 'next/server'
import { inboxDb } from '@/lib/inbox/inbox-db'
import { getSupabaseAdmin } from '@/lib/supabase'
import { redis } from '@/lib/redis'
import { createLeadShortLink } from '@/lib/handoff/short-link'
import { sendWhatsAppMessage } from '@/lib/whatsapp-send'
import { fetchWithTimeout } from '@/lib/server-http'
import { formatPhoneNumberDisplay, normalizePhoneNumber } from '@/lib/phone-formatter'
import { canonicalPhoneDigits, getHandoffAlertConfig, type HandoffAlertConfig } from './handoff-alert-config'
import type { InboxConversation, InboxMessage } from '@/types'

const LOG_PREFIX = '[HANDOFF-ALERT]'

/** Timeout por chamada externa (WhatsApp / webhook). */
export const HANDOFF_ALERT_CALL_TIMEOUT_MS = 8_000
/** Espera antes de repetir o webhook quando o OpenBot responde 503. */
export const OPENBOT_RETRY_DELAY_MS = 1_000
/** Janela de deduplicação por conversa. */
export const HANDOFF_ALERT_DEDUP_TTL_SECONDS = 120
/** Timeout para carregar a conversa e para o dedup (mantém o total curto). */
const CONTEXT_TIMEOUT_MS = 3_000
const CLAIM_TIMEOUT_MS = 2_000
/** Tamanho máximo do resumo montado a partir das mensagens do lead. */
export const FALLBACK_SUMMARY_MAX_CHARS = 300
/** Tamanho máximo do resumo da IA no aviso. */
const AI_SUMMARY_MAX_CHARS = 700

export const OPENBOT_HANDOFF_EVENT_TYPE = 'terranoa.lead.handoff'

const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+\s*@\s*[\p{L}\p{N}-]+(\s*\.\s*[\p{L}\p{N}-]+)+/gu

/** Código da Meta para "fora da janela de 24 h" (re-engagement message). */
const META_ERROR_OUTSIDE_WINDOW = 131047
const TEMPLATE_FALLBACK_TTL_SECONDS = 24 * 60 * 60
const TEMPLATE_FALLBACK_PREFIX = 'handoff-alert:template-fallback:'

// =============================================================================
// Tipos
// =============================================================================

export type HandoffAlertSource =
  | 'ai-respond'
  | 'ai-respond-error'
  | 'inbox-webhook'
  | 'inbox-chat'
  | 'inbox-service'

export interface HandoffAlertInput {
  conversationId: string
  /** Motivo do handoff (handoffReason da IA, ou "erro técnico"). */
  reason?: string | null
  /** Resumo da IA (handoffSummary). Vazio → últimas mensagens do lead. */
  summary?: string | null
  /** Momento do handoff (ms epoch ou Date). Base do delivery-id. */
  handoffAt: number | Date
  source: HandoffAlertSource
}

/** Dados do lead/conversa usados para montar o aviso. */
export interface HandoffLeadContext {
  /** Nome completo do contato (só o primeiro nome é usado). */
  contactName: string | null
  /** Telefone do lead (formato livre). Só vai para o WhatsApp do dono, nunca para o webhook. */
  leadPhone: string | null
  /** Origem já resolvida (anúncio, campanha, tags...). */
  origin: string
  /** Últimas mensagens de texto do lead (mais antiga → mais recente). */
  recentInboundTexts: string[]
}

/** Dados finais (já formatados) do aviso. */
export interface HandoffAlertData {
  conversationId: string
  label: string
  firstName: string
  leadPhoneDisplay: string | null
  /** Link wa.me com a mensagem pronta para o corretor chamar o lead (só no aviso ao dono, nunca no webhook). */
  leadWhatsAppLink: string | null
  origin: string
  /** dd/mm HH:mm em America/Sao_Paulo */
  time: string
  occurredAt: string
  reason: string
  summary: string
  /** Resumo para o webhook: dados pessoais mascarados ANTES de truncar. */
  summaryForWebhook: string
  conversationLink: string | null
  deliveryId: string
}

export interface OpenBotWebhookBody {
  type: typeof OPENBOT_HANDOFF_EVENT_TYPE
  occurredAt: string
  data: {
    nome: string
    origem: string
    horario: string
    resumo: string
    motivo: string
    link_conversa: string | null
  }
}

export type ChannelResult = 'sent' | 'sent-text' | 'sent-template' | 'skipped' | 'failed'

export interface HandoffAlertResult {
  status: 'disabled' | 'duplicate' | 'done'
  whatsapp: ChannelResult
  webhook: ChannelResult
}

export interface HandoffAlertDeps {
  loadContext: (conversationId: string) => Promise<HandoffLeadContext>
  sendWhatsApp: typeof sendWhatsAppMessage
  fetch: (url: string, init: RequestInit & { timeoutMs?: number }) => Promise<Response>
  claim: (conversationId: string) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  now: () => number
  isOwnerWindowOpen: (ownerPhone: string, hours: number, now: number) => Promise<boolean | null>
}

export function decideHandoffAlertChannel(windowOpen: boolean | null, templateEnabled: boolean): 'text' | 'template' {
  // Só usa template com a janela CONFIRMADA fechada. Janela incerta (consulta falhou) vai por
  // texto livre, que já cai no template se a Meta recusar por janela (131047 síncrono ou assíncrono).
  return templateEnabled && windowOpen === false ? 'template' : 'text'
}

export function sanitizeTemplateParameter(value: string | null | undefined, max = 500): string {
  const clean = String(value ?? '').replace(/[\n\t\r]/g, ' ').replace(/ {5,}/g, '    ').trim()
  return (clean || '—').slice(0, max)
}

export function buildHandoffTemplateParams(data: HandoffAlertData): Record<string, string[]> {
  return {
    body: [data.firstName, [data.leadPhoneDisplay, data.leadWhatsAppLink].filter(Boolean).join(' · '), data.origin, data.time, data.reason, data.summary].map((v, i) => sanitizeTemplateParameter(v, i === 5 ? 300 : 500)),
    button: [sanitizeTemplateParameter(data.conversationId, 256)],
  }
}

/** Processa apenas falhas de janela registradas para avisos de handoff. */
export async function handleHandoffAlertStatusFailure(messageId: string, errorCode: number): Promise<boolean> {
  if (errorCode !== META_ERROR_OUTSIDE_WINDOW || !redis) return false
  const key = `${TEMPLATE_FALLBACK_PREFIX}${messageId}`
  try {
    const raw = await redis.get<string>(key)
    if (!raw) return false
    const claimKey = `${key}:claimed`
    if (await redis.set(claimKey, '1', { nx: true, ex: TEMPLATE_FALLBACK_TTL_SECONDS }) !== 'OK') return false
    await redis.del(key)
    const saved = JSON.parse(raw) as { to: string; params: Record<string, string[]>; templateName: string; language: string }
    const result = await sendWhatsAppMessage({ to: saved.to, type: 'template', templateName: saved.templateName, templateLanguage: saved.language, templateParams: saved.params })
    console.log(`${LOG_PREFIX} status fallback whatsapp=${result.success ? 'sent-template' : 'failed'}`)
    return result.success
  } catch {
    console.warn(`${LOG_PREFIX} status fallback whatsapp=failed`)
    return false
  }
}

// =============================================================================
// Disparo (fora do caminho crítico)
// =============================================================================

/**
 * Agenda o alerta para rodar depois da resposta (`after()` do Next).
 * Síncrono, nunca lança. Desligado → não agenda nada.
 */
export function scheduleHandoffAlert(input: HandoffAlertInput): void {
  try {
    if (!getHandoffAlertConfig().enabled) return

    const task = async () => {
      await sendHandoffAlert(input)
    }

    try {
      after(task)
    } catch {
      // Fora de um request (ex.: script/teste): roda em background sem bloquear.
      void task().catch((error) => {
        console.error(`${LOG_PREFIX} Falha inesperada (conversation=${input.conversationId}):`, errorMessage(error))
      })
    }
  } catch (error) {
    console.error(`${LOG_PREFIX} Falha ao agendar alerta (conversation=${input.conversationId}):`, errorMessage(error))
  }
}

/**
 * Executa o alerta (WhatsApp + webhook, em paralelo e independentes).
 * Nunca lança erro.
 */
export async function sendHandoffAlert(
  input: HandoffAlertInput,
  deps: Partial<HandoffAlertDeps> = {}
): Promise<HandoffAlertResult> {
  const d: HandoffAlertDeps = { ...defaultDeps, ...deps }

  try {
    const config = getHandoffAlertConfig()
    if (!config.enabled) {
      return { status: 'disabled', whatsapp: 'skipped', webhook: 'skipped' }
    }

    const wantsWhatsApp = !!config.ownerPhone
    const wantsWebhook = !!(config.webhookUrl && config.webhookSecret)
    if (!wantsWhatsApp && !wantsWebhook) {
      console.log(`${LOG_PREFIX} Ligado, mas sem destino configurado (WhatsApp/webhook) — nada a enviar`)
      return { status: 'done', whatsapp: 'skipped', webhook: 'skipped' }
    }

    let claimed = true
    try {
      claimed = await withTimeout(d.claim(input.conversationId), CLAIM_TIMEOUT_MS, 'dedup')
    } catch (error) {
      console.warn(`${LOG_PREFIX} Dedup indisponível, seguindo (fail-open):`, errorMessage(error))
    }
    if (!claimed) {
      console.log(`${LOG_PREFIX} Alerta já enviado recentemente para conversation=${input.conversationId} — ignorando duplicado`)
      return { status: 'duplicate', whatsapp: 'skipped', webhook: 'skipped' }
    }

    let context: HandoffLeadContext
    try {
      context = await withTimeout(d.loadContext(input.conversationId), CONTEXT_TIMEOUT_MS, 'carregar conversa')
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} Falha ao carregar dados da conversa=${input.conversationId} (enviando aviso com dados mínimos):`,
        errorMessage(error)
      )
      context = { contactName: null, leadPhone: null, origin: 'WhatsApp', recentInboundTexts: [] }
    }

    const data: HandoffAlertData = buildHandoffAlertData(input, context, config)
    if (data.leadWhatsAppLink) {
      // Link curto no próprio domínio (/w/<código>); se falhar, segue com o wa.me completo.
      try {
        const short = await withTimeout(createLeadShortLink(data.leadWhatsAppLink, config.appUrl), CLAIM_TIMEOUT_MS, 'link curto')
        if (short) data.leadWhatsAppLink = short
      } catch {
        console.warn(`${LOG_PREFIX} Link curto indisponível, usando wa.me completo`)
      }
    }

    let ownerWindowOpen: boolean | null = null
    if (wantsWhatsApp) {
      try { ownerWindowOpen = await withTimeout(d.isOwnerWindowOpen(config.ownerPhone as string, config.windowHours, d.now()), CONTEXT_TIMEOUT_MS, 'janela do dono') } catch { ownerWindowOpen = null }
    }
    const channel = decideHandoffAlertChannel(ownerWindowOpen, config.templateEnabled)

    const [whatsapp, webhook] = await Promise.all([
      wantsWhatsApp ? sendOwnerWhatsApp(data, config, d, channel) : Promise.resolve<ChannelResult>('skipped'),
      wantsWebhook ? postOpenBotWebhook(data, config, d) : Promise.resolve<ChannelResult>('skipped'),
    ])

    console.log(
      `${LOG_PREFIX} conversation=${input.conversationId} source=${input.source} whatsapp=${whatsapp} webhook=${webhook}`
    )
    return { status: 'done', whatsapp, webhook }
  } catch (error) {
    console.error(`${LOG_PREFIX} Falha inesperada (conversation=${input.conversationId}):`, errorMessage(error))
    return { status: 'done', whatsapp: 'failed', webhook: 'failed' }
  }
}

// =============================================================================
// Montagem dos dados / textos
// =============================================================================

export function buildHandoffAlertData(
  input: HandoffAlertInput,
  context: HandoffLeadContext,
  config: Pick<HandoffAlertConfig, 'label' | 'appUrl'>
): HandoffAlertData {
  const handoffAtMs = input.handoffAt instanceof Date ? input.handoffAt.getTime() : Number(input.handoffAt)
  const safeMs = Number.isFinite(handoffAtMs) ? handoffAtMs : Date.now()
  const aiSummary = cleanText(input.summary)

  return {
    conversationId: input.conversationId,
    label: config.label,
    firstName: extractFirstName(context.contactName),
    leadPhoneDisplay: formatLeadPhone(context.leadPhone),
    leadWhatsAppLink: buildLeadWhatsAppLink(context.leadPhone, extractFirstName(context.contactName), config.label),
    origin: cleanText(context.origin) || 'WhatsApp',
    time: formatHandoffTime(safeMs),
    occurredAt: new Date(safeMs).toISOString(),
    reason: cleanText(input.reason),
    summary: aiSummary ? truncate(aiSummary, AI_SUMMARY_MAX_CHARS) : buildFallbackSummary(context.recentInboundTexts),
    summaryForWebhook: aiSummary
      ? truncate(redactPersonalData(aiSummary), AI_SUMMARY_MAX_CHARS)
      : buildFallbackSummary(context.recentInboundTexts.map(redactPersonalData)),
    conversationLink: config.appUrl ? `${config.appUrl}/inbox/${encodeURIComponent(input.conversationId)}` : null,
    deliveryId: `handoff-${input.conversationId}-${safeMs}`,
  }
}

/** Texto do aviso para o dono. Linhas sem valor são omitidas. */
/**
 * Link https://wa.me/<dígitos>?text=<mensagem pronta> para o corretor abrir a conversa com o lead.
 * Sem preço, prazo nem condição no texto. Sem nome → começa em "Oi, tudo bem?".
 */
export function buildLeadWhatsAppLink(
  phone: string | null | undefined,
  firstName: string | null | undefined,
  label: string = 'Terranoá'
): string | null {
  let digits = String(phone || '').replace(/\D/g, '')
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`
  if (digits.length < 12 || digits.length > 15) return null
  const name = (firstName || '').trim()
  const greeting = name && name.toLowerCase() !== 'sem nome' ? `Oi, ${name}, tudo bem?` : 'Oi, tudo bem?'
  const text = `${greeting} Aqui é do time de corretores do ${label}, na Lapa. A Lia, nossa assistente virtual, me passou a sua conversa. Posso te ajudar por aqui?`
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}

export function buildOwnerWhatsAppText(data: HandoffAlertData): string {
  const fields: Array<[string, string | null]> = [
    ['Nome', data.firstName],
    ['Telefone', data.leadPhoneDisplay],
    ['Chamar no WhatsApp', data.leadWhatsAppLink],
    ['Origem', data.origin],
    ['Horário', data.time],
    ['Motivo', data.reason],
    ['Resumo', data.summary],
  ]

  const lines = [`🔔 ${data.label}: lead para atendimento humano`, '']
  for (const [label, value] of fields) {
    if (value) lines.push(`${label}: ${value}`)
  }
  if (data.conversationLink) {
    lines.push('', `Abrir conversa: ${data.conversationLink}`)
  }
  return lines.join('\n')
}

/** Corpo do webhook (sem telefone, e-mail ou documento do lead). */
export function buildOpenBotWebhookBody(data: HandoffAlertData): OpenBotWebhookBody {
  return {
    type: OPENBOT_HANDOFF_EVENT_TYPE,
    occurredAt: data.occurredAt,
    data: {
      nome: data.firstName,
      origem: redactOrigin(data.origin),
      horario: data.time,
      resumo: data.summaryForWebhook,
      motivo: redactPersonalData(data.reason),
      link_conversa: data.conversationLink,
    },
  }
}

/**
 * Assinatura do webhook do OpenBot:
 * `sha256=<hex HMAC-SHA256 de "<timestamp>.<delivery-id>.<corpo exato>">`.
 */
export function signOpenBotWebhook(
  secret: string,
  timestamp: string | number,
  deliveryId: string,
  body: string
): string {
  const hex = createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${body}`).digest('hex')
  return `sha256=${hex}`
}

/** Primeiro nome do contato; "sem nome" quando não houver. */
export function extractFirstName(name: string | null | undefined): string {
  const first = cleanText(name).split(' ')[0] || ''
  // Só aceita "cara de nome": letras (e hífen/apóstrofo). Telefone, e-mail ou documento
  // salvos no campo nome viram "sem nome".
  if (!first || !/^[\p{L}\p{M}'’-]+$/u.test(first)) return 'sem nome'
  return first
}

/** dd/mm HH:mm em America/Sao_Paulo. */
export function formatHandoffTime(ms: number): string {
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value || '00'
  return `${get('day')}/${get('month')} ${get('hour')}:${get('minute')}`
}

/** Resumo a partir das últimas mensagens do lead (máx. ~300 caracteres). */
export function buildFallbackSummary(texts: string[]): string {
  const cleaned = texts.map((t) => cleanText(t)).filter(Boolean)
  if (cleaned.length === 0) return ''
  return truncate(cleaned.slice(-3).join(' / '), FALLBACK_SUMMARY_MAX_CHARS)
}

/**
 * Remove dados pessoais de texto livre (resumo/motivo podem citar o que o lead digitou):
 * e-mails, CPF/CNPJ e sequências que parecem telefone.
 */
export function redactPersonalData(text: string): string {
  if (!text) return text
  return text
    .replace(EMAIL_PATTERN, '[e-mail]')
    // CPF / CNPJ / RG (com ou sem pontuação, separadores . , / -)
    .replace(/\b\d{3}[.,\s]?\d{3}[.,\s]?\d{3}[-.,\s/]?\d{2}\b/g, '[documento]')
    .replace(/\b\d{2}[.,]?\d{3}[.,]?\d{3}[/.,]?\d{4}[-.,]?\d{2}\b/g, '[documento]')
    .replace(/\b\d{1,2}[.,]?\d{3}[.,]?\d{3}-?[\dxX]\b/g, '[documento]')
    // Telefone: 8+ dígitos com separadores comuns
    .replace(/(?:\+?\d[\s().\/,_-]*){7,}\d/g, '[telefone]')
}

/** Origem para o webhook: mascara dados pessoais, preservando o ID numérico do anúncio. */
function redactOrigin(origin: string): string {
  const match = origin.match(/^(.*?)(\s*\(ID \d+\))?$/)
  const head = match?.[1] ?? origin
  const adId = match?.[2] ?? ''
  return `${redactPersonalData(head)}${adId}`
}

function formatLeadPhone(phone: string | null): string | null {
  if (!phone) return null
  const normalized = normalizePhoneNumber(phone)
  if (!normalized) return null
  return formatPhoneNumberDisplay(normalized, 'international')
}

function cleanText(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1).trimEnd()}…`
}

// =============================================================================
// Canais
// =============================================================================

async function sendOwnerWhatsApp(
  data: HandoffAlertData,
  config: HandoffAlertConfig,
  d: HandoffAlertDeps,
  channel: 'text' | 'template'
): Promise<ChannelResult> {
  try {
    if (channel === 'template') return await sendOwnerTemplateOrText(data, config, d)
    const result = await withTimeout(
      d.sendWhatsApp({ to: config.ownerPhone as string, type: 'text', text: buildOwnerWhatsAppText(data) }),
      HANDOFF_ALERT_CALL_TIMEOUT_MS,
      'WhatsApp'
    )

    if (result.success) {
      if (result.messageId && redis && config.templateEnabled) {
        const saved = { to: config.ownerPhone, params: buildHandoffTemplateParams(data), templateName: config.templateName, language: config.templateLanguage }
        try {
          await redis.set(`${TEMPLATE_FALLBACK_PREFIX}${result.messageId}`, JSON.stringify(saved), { ex: TEMPLATE_FALLBACK_TTL_SECONDS })
        } catch {
          // O aviso já foi aceito; falha do registro não deve afetar o fluxo.
        }
      }
      return 'sent-text'
    }

    const code = extractMetaErrorCode(result.details)
    if (code === META_ERROR_OUTSIDE_WINDOW) {
      console.warn(
        `${LOG_PREFIX} WhatsApp ao dono recusado: janela de 24 h fechada (Meta ${code}). ` +
          `O dono precisa mandar uma mensagem ao número para reabrir. conversation=${data.conversationId}`
      )
      if (config.templateEnabled) return sendOwnerTemplate(data, config, d)
    } else {
      // Não loga result.error: pode conter o número de destino.
      console.error(`${LOG_PREFIX} WhatsApp ao dono falhou (conversation=${data.conversationId}, code=${code ?? 'n/a'})`)
    }
    return 'failed'
  } catch (error) {
    if (config.templateEnabled && extractMetaErrorCode(error) === META_ERROR_OUTSIDE_WINDOW) {
      return sendOwnerTemplate(data, config, d)
    }
    console.error(`${LOG_PREFIX} WhatsApp ao dono falhou (conversation=${data.conversationId}):`, errorMessage(error))
    return 'failed'
  }
}

/**
 * Janela fechada: tenta o template; se ele falhar (ex.: conta sem forma de pagamento, 131042),
 * tenta o texto livre uma única vez, sem registrar fallback, para não perder o aviso quando a
 * janela ainda estiver aberta (margem de 23 h × 24 h reais).
 */
async function sendOwnerTemplateOrText(data: HandoffAlertData, config: HandoffAlertConfig, d: HandoffAlertDeps): Promise<ChannelResult> {
  let templateResult: ChannelResult = 'failed'
  try {
    templateResult = await sendOwnerTemplate(data, config, d)
  } catch {
    templateResult = 'failed'
  }
  if (templateResult !== 'failed') return templateResult
  console.warn(`${LOG_PREFIX} Template ao dono falhou; tentando texto livre (conversation=${data.conversationId})`)
  try {
    const result = await withTimeout(
      d.sendWhatsApp({ to: config.ownerPhone as string, type: 'text', text: buildOwnerWhatsAppText(data) }),
      HANDOFF_ALERT_CALL_TIMEOUT_MS,
      'WhatsApp'
    )
    return result.success ? 'sent-text' : 'failed'
  } catch {
    return 'failed'
  }
}

async function sendOwnerTemplate(data: HandoffAlertData, config: HandoffAlertConfig, d: HandoffAlertDeps): Promise<ChannelResult> {
  const result = await withTimeout(d.sendWhatsApp({ to: config.ownerPhone as string, type: 'template', templateName: config.templateName,
    templateLanguage: config.templateLanguage, templateParams: buildHandoffTemplateParams(data) }), HANDOFF_ALERT_CALL_TIMEOUT_MS, 'WhatsApp template')
  return result.success ? 'sent-template' : 'failed'
}

async function postOpenBotWebhook(
  data: HandoffAlertData,
  config: HandoffAlertConfig,
  d: HandoffAlertDeps
): Promise<ChannelResult> {
  const url = config.webhookUrl as string
  const secret = config.webhookSecret as string
  const body = JSON.stringify(buildOpenBotWebhookBody(data))

  const attempt = async (): Promise<number> => {
    const timestamp = String(Math.floor(d.now() / 1000))
    const response = await d.fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openbot-timestamp': timestamp,
        'x-openbot-delivery-id': data.deliveryId,
        'x-openbot-signature': signOpenBotWebhook(secret, timestamp, data.deliveryId, body),
      },
      body,
      // Não segue redirect: evita reenviar corpo + assinatura para outro destino.
      redirect: 'error',
      timeoutMs: HANDOFF_ALERT_CALL_TIMEOUT_MS,
    })
    return response.status
  }

  try {
    let status = await attempt()
    if (status === 503) {
      console.warn(`${LOG_PREFIX} OpenBot respondeu 503 — tentando de novo em ${OPENBOT_RETRY_DELAY_MS}ms (delivery=${data.deliveryId})`)
      await d.sleep(OPENBOT_RETRY_DELAY_MS)
      status = await attempt()
    }

    if (status === 202) return 'sent'
    if (status === 200) {
      console.log(`${LOG_PREFIX} OpenBot: entrega já recebida antes (duplicado ok, delivery=${data.deliveryId})`)
      return 'sent'
    }

    console.error(`${LOG_PREFIX} Webhook OpenBot falhou com status ${status} (delivery=${data.deliveryId})`)
    return 'failed'
  } catch (error) {
    console.error(`${LOG_PREFIX} Webhook OpenBot falhou (delivery=${data.deliveryId}):`, errorMessage(error))
    return 'failed'
  }
}

// =============================================================================
// Dados da conversa / origem
// =============================================================================

interface ReferralLike {
  source_type?: unknown
  source_id?: unknown
  headline?: unknown
}

/**
 * Melhor origem disponível, em ordem:
 * 1. Referral de anúncio Click-to-WhatsApp salvo no payload da mensagem recebida;
 * 2. Campanha (template de campanha sincronizado no inbox);
 * 3. Campo personalizado do contato (origem/source/utm_source/utm_campaign);
 * 4. Tags do contato;
 * 5. "WhatsApp".
 */
export function resolveOrigin(input: {
  referral?: ReferralLike | null
  campaignName?: string | null
  customFields?: Record<string, unknown> | null
  tags?: unknown
}): string {
  const referral = input.referral
  if (referral && typeof referral === 'object') {
    const headline = cleanText(typeof referral.headline === 'string' ? referral.headline : '')
    const sourceType = String(referral.source_type || '').toLowerCase()
    const kind = sourceType === 'post' ? 'Publicação' : 'Anúncio'
    if (headline) return truncate(`${kind}: ${headline}`, 120)
    const sourceId = cleanText(typeof referral.source_id === 'string' ? referral.source_id : '')
    return sourceId ? `${kind} (ID ${sourceId})` : kind
  }

  const campaign = cleanText(input.campaignName)
  if (campaign) return truncate(`Campanha: ${campaign}`, 120)

  const customFields = input.customFields
  if (customFields && typeof customFields === 'object') {
    for (const key of ['origem', 'origin', 'source', 'utm_source', 'utm_campaign']) {
      const value = customFields[key]
      if (typeof value === 'string' && cleanText(value)) return truncate(cleanText(value), 120)
    }
  }

  if (Array.isArray(input.tags)) {
    const tags = input.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim())
    if (tags.length > 0) return truncate(`Tags: ${tags.join(', ')}`, 120)
  }

  return 'WhatsApp'
}

function findReferral(messages: Array<Pick<InboxMessage, 'direction' | 'payload'>>): ReferralLike | null {
  for (const m of messages) {
    const referral = m.direction === 'inbound' ? (m.payload as { referral?: unknown } | null)?.referral : null
    if (referral && typeof referral === 'object') return referral as ReferralLike
  }
  return null
}

function findCampaignMessage(messages: Array<Pick<InboxMessage, 'payload'>>): { campaignId?: string; templateName?: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const payload = messages[i].payload as { type?: unknown; campaign_id?: unknown; template_name?: unknown } | null
    if (payload?.type === 'campaign_template') {
      return {
        campaignId: typeof payload.campaign_id === 'string' ? payload.campaign_id : undefined,
        templateName: typeof payload.template_name === 'string' ? payload.template_name : undefined,
      }
    }
  }
  return null
}

/** Carrega conversa, contato e mensagens recentes e resolve a origem. */
export async function loadHandoffLeadContext(conversationId: string): Promise<HandoffLeadContext> {
  const conversation: InboxConversation | null = await inboxDb.getConversation(conversationId)
  if (!conversation) throw new Error('conversa não encontrada')

  const { messages } = await inboxDb.listMessages(conversationId, { limit: 20 })
  const supabase = getSupabaseAdmin()

  // Referral: normalmente fica na PRIMEIRA mensagem do lead, que pode estar fora das 20 últimas.
  let referral = findReferral(messages)
  if (!referral && supabase) {
    try {
      const { data } = await supabase
        .from('inbox_messages')
        .select('direction, payload')
        .eq('conversation_id', conversationId)
        .eq('direction', 'inbound')
        .not('payload->referral', 'is', null)
        .order('created_at', { ascending: true })
        .limit(1)
      referral = findReferral((data || []) as Array<Pick<InboxMessage, 'direction' | 'payload'>>)
    } catch {
      // best-effort
    }
  }

  let campaignName: string | null = null
  if (!referral) {
    let campaign = findCampaignMessage(messages)
    if (!campaign && supabase) {
      try {
        const { data } = await supabase
          .from('inbox_messages')
          .select('payload')
          .eq('conversation_id', conversationId)
          .eq('payload->>type', 'campaign_template')
          .order('created_at', { ascending: false })
          .limit(1)
        campaign = findCampaignMessage((data || []) as Array<Pick<InboxMessage, 'payload'>>)
      } catch {
        // best-effort
      }
    }
    if (campaign) {
      campaignName = campaign.templateName || null
      if (campaign.campaignId && supabase) {
        try {
          const { data } = await supabase.from('campaigns').select('name').eq('id', campaign.campaignId).maybeSingle()
          if (data?.name) campaignName = String(data.name)
        } catch {
          // best-effort
        }
      }
    }
  }

  const contact = conversation.contact as
    | (InboxConversation['contact'] & { custom_fields?: Record<string, unknown> | null; tags?: unknown })
    | undefined

  const recentInboundTexts = messages
    .filter((m) => m.direction === 'inbound' && m.message_type !== 'internal_note')
    .map((m) => m.content)
    .filter((c): c is string => typeof c === 'string' && !!c.trim() && !/^\[[a-z_]+\]$/i.test(c.trim()))

  return {
    contactName: contact?.name || null,
    leadPhone: conversation.phone || contact?.phone || null,
    origin: resolveOrigin({
      referral,
      campaignName,
      customFields: contact?.custom_fields || null,
      tags: contact?.tags,
    }),
    recentInboundTexts,
  }
}

// =============================================================================
// Infra
// =============================================================================

const memoryClaims = new Map<string, number>()

/** Reserva o envio para a conversa (SET NX no Redis; fallback em memória). */
export async function claimHandoffAlert(conversationId: string): Promise<boolean> {
  const key = `handoff-alert:sent:${conversationId}`
  if (redis) {
    try {
      const result = await redis.set(key, String(Date.now()), { nx: true, ex: HANDOFF_ALERT_DEDUP_TTL_SECONDS })
      return result === 'OK'
    } catch (error) {
      console.warn(`${LOG_PREFIX} Redis indisponível para dedup, usando memória:`, errorMessage(error))
    }
  }

  const now = Date.now()
  for (const [k, expiresAt] of memoryClaims) {
    if (expiresAt <= now) memoryClaims.delete(k)
  }
  if (memoryClaims.has(key)) return false
  memoryClaims.set(key, now + HANDOFF_ALERT_DEDUP_TTL_SECONDS * 1000)
  return true
}

function extractMetaErrorCode(details: unknown): number | null {
  if (!details || typeof details !== 'object') return null
  const obj = details as { error?: { code?: unknown }; details?: unknown; code?: unknown }
  const code = obj.error?.code ?? obj.code
  if (typeof code === 'number') return code
  if (obj.details && obj.details !== details) return extractMetaErrorCode(obj.details)
  return null
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout (${label}, ${ms}ms)`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const defaultDeps: HandoffAlertDeps = {
  loadContext: loadHandoffLeadContext,
  sendWhatsApp: sendWhatsAppMessage,
  fetch: (url, init) => fetchWithTimeout(url, init),
  claim: claimHandoffAlert,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  isOwnerWindowOpen: isHandoffOwnerWindowOpen,
}

async function isHandoffOwnerWindowOpen(ownerPhone: string, hours: number, now: number): Promise<boolean | null> {
  const supabase = getSupabaseAdmin()
  if (!supabase) return null
  // Busca direta pelas variantes do número do dono (com/sem "+", com/sem o nono dígito BR),
  // em vez de varrer a tabela inteira — conversas além de um limite seriam ignoradas.
  const canonical = canonicalPhoneDigits(ownerPhone)
  const variants = new Set<string>([canonical])
  if (/^55\d{2}9\d{8}$/.test(canonical)) variants.add(canonical.slice(0, 4) + canonical.slice(5))
  for (const v of Array.from(variants)) variants.add(`+${v}`)
  const { data: conversations, error } = await supabase.from('inbox_conversations').select('id, phone').in('phone', Array.from(variants))
  if (error || !conversations) return null
  const ids = conversations.filter((row: { id: string; phone: string }) => canonicalPhoneDigits(row.phone) === canonical).map((row: { id: string }) => row.id)
  if (!ids.length) return false
  const { data: messages, error: messageError } = await supabase.from('inbox_messages').select('created_at')
    .in('conversation_id', ids).eq('direction', 'inbound').order('created_at', { ascending: false }).limit(1)
  if (messageError) return null
  const timestamp = messages?.[0]?.created_at ? Date.parse(messages[0].created_at) : NaN
  return Number.isFinite(timestamp) && now - timestamp < hours * 60 * 60 * 1000
}
