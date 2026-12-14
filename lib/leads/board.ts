/**
 * Monta a lista do painel: lead_board + conversas recentes do inbox + histórico.
 * Função pura (sem banco) para facilitar testes.
 */
import { canonicalPhoneDigits } from '@/lib/handoff/handoff-alert-config'
import type { LeadBoardConfig, LeadChange, LeadEvent, LeadItem } from './constants'
import { isCustomLeadText, leadTextTemplate, resolveLeadText, resolveRowLeadText, rowLeadTextTemplate } from './message'
import type { LeadBoardRow, LeadConversationRow } from './repo'

export interface BuildLeadListInput {
  rows: LeadBoardRow[]
  conversations: LeadConversationRow[]
  events: LeadEvent[]
  /** Trilha de alterações (vazia para atendente). */
  changes?: LeadChange[]
  config: LeadBoardConfig
  /** Telefone do dono (HANDOFF_ALERT_WHATSAPP_TO) — nunca aparece no painel. */
  ownerPhone: string | null
  /** Admin vê ocultos; atendente não. */
  includeHidden: boolean
}

/**
 * Texto pronto padrão (sem texto definido pelo admin): o padrão novo com o primeiro nome.
 * Ver lib/leads/message.ts (padrão antigo é trocado na leitura, sem reescrever o banco).
 */
export function defaultInboxText(contactName: string | null): string {
  return resolveLeadText('', contactName)
}

/** Prioridade e pedido de uma conversa do inbox sem linha no lead_board. */
export function inboxDefaults(conv: LeadConversationRow, config: LeadBoardConfig) {
  const summary = (conv.handoff_summary || '').trim()
  return {
    prioridade: summary ? '0' : config.prioridade_inbox,
    pedido: summary,
  }
}

export function buildLeadList(input: BuildLeadListInput): LeadItem[] {
  const owner = input.ownerPhone ? canonicalPhoneDigits(input.ownerPhone) : ''

  // Conversa mais recente por telefone canônico
  const convByPhone = new Map<string, LeadConversationRow>()
  for (const c of input.conversations) {
    const key = canonicalPhoneDigits(c.phone)
    if (!/^55\d{10,11}$/.test(key)) continue
    const prev = convByPhone.get(key)
    if (!prev || (c.last_message_at || '') > (prev.last_message_at || '')) convByPhone.set(key, c)
  }

  // Histórico por telefone, mais recente primeiro
  const eventsByPhone = new Map<string, LeadEvent[]>()
  for (const e of input.events) {
    const list = eventsByPhone.get(e.lead_phone) ?? []
    list.push(e)
    eventsByPhone.set(e.lead_phone, list)
  }
  for (const list of eventsByPhone.values()) {
    list.sort((a, b) => (b.occurred_at.localeCompare(a.occurred_at)) || b.created_at.localeCompare(a.created_at))
  }

  // Trilha por telefone, mais recente primeiro
  const changesByPhone = new Map<string, LeadChange[]>()
  for (const c of input.changes ?? []) {
    const list = changesByPhone.get(c.lead_phone) ?? []
    list.push(c)
    changesByPhone.set(c.lead_phone, list)
  }
  for (const list of changesByPhone.values()) list.sort((a, b) => b.changed_at.localeCompare(a.changed_at))

  const leads: LeadItem[] = []
  const seen = new Set<string>()

  for (const row of input.rows) {
    const phone = canonicalPhoneDigits(row.phone)
    if (!phone || seen.has(phone) || phone === owner) continue
    seen.add(phone)
    if (row.oculto && !input.includeHidden) continue
    const conv = convByPhone.get(phone)
    const nome = row.nome || conv?.contact_name || ''
    leads.push({
      phone,
      nome,
      prioridade: row.prioridade,
      pedido: row.pedido,
      // Só texto gravado à mão no painel é personalizado; o da importação segue o padrão Pandora.
      texto_pronto: resolveRowLeadText(row, nome),
      texto_modelo: rowLeadTextTemplate(row),
      texto_personalizado: isCustomLeadText(row),
      ultima: row.ultima || conv?.last_message_preview || null,
      ultima_at: conv?.last_message_at ?? null,
      oculto: row.oculto,
      origem: row.origem,
      versao: row.updated_at ?? null,
      conversation_id: row.conversation_id ?? conv?.id ?? null,
      eventos: eventsByPhone.get(phone) ?? [],
      alteracoes: changesByPhone.get(phone) ?? [],
    })
  }

  for (const [phone, conv] of convByPhone) {
    if (seen.has(phone) || phone === owner) continue
    seen.add(phone)
    const d = inboxDefaults(conv, input.config)
    leads.push({
      phone,
      nome: conv.contact_name || '',
      prioridade: d.prioridade,
      pedido: d.pedido,
      texto_pronto: resolveLeadText('', conv.contact_name),
      texto_modelo: leadTextTemplate(''),
      texto_personalizado: false,
      ultima: conv.last_message_preview,
      ultima_at: conv.last_message_at,
      oculto: false,
      origem: 'inbox',
      versao: null,
      conversation_id: conv.id,
      eventos: eventsByPhone.get(phone) ?? [],
      alteracoes: changesByPhone.get(phone) ?? [],
    })
  }

  // Ordem: prioridade (ordem do config), depois interação mais recente
  const order = Object.keys(input.config.prioridades)
  const rank = (p: string) => {
    const i = order.indexOf(p)
    return i === -1 ? order.length : i
  }
  leads.sort((a, b) => rank(a.prioridade) - rank(b.prioridade) || (b.ultima_at || '').localeCompare(a.ultima_at || ''))
  return leads
}
