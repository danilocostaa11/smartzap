/**
 * Painel de leads — funções puras (contadores, filtros, busca, formatação).
 * Sem React: testadas em lead-board-filters.test.ts.
 */
import {
  LEAD_DONE_STATUSES,
  LEAD_FIELD_LABELS,
  type LeadBoardConfig,
  type LeadChange,
  type LeadEvent,
  type LeadItem,
} from '@/lib/leads/constants'

/** 'all' | 'sem' | 'com' | 'ocultos' | `p:<código da prioridade>` */
export type LeadFilter = 'all' | 'sem' | 'com' | 'ocultos' | `p:${string}`

export interface LeadCounters {
  total: number
  corretorSemAtendimento: number
  semAtendimento: number
  atendidos: number
}

export interface LeadChip {
  id: LeadFilter
  label: string
}

/** Contadores do topo. Leads ocultos nunca entram na contagem. */
export function computeLeadCounters(leads: readonly LeadItem[]): LeadCounters {
  const counters: LeadCounters = { total: 0, corretorSemAtendimento: 0, semAtendimento: 0, atendidos: 0 }
  for (const lead of leads) {
    if (lead.oculto) continue
    counters.total++
    if (lead.eventos.length === 0) {
      counters.semAtendimento++
      if (lead.prioridade === '0') counters.corretorSemAtendimento++
    } else {
      counters.atendidos++
    }
  }
  return counters
}

/** Chips na ordem: Todos, prioridades (ordem do config), Sem/Já atendidos, Ocultos (admin). */
export function buildLeadChips(config: Pick<LeadBoardConfig, 'prioridades'>, canEdit: boolean): LeadChip[] {
  const chips: LeadChip[] = [{ id: 'all', label: 'Todos' }]
  for (const [code, label] of Object.entries(config.prioridades)) {
    chips.push({ id: `p:${code}`, label })
  }
  chips.push({ id: 'sem', label: 'Sem atendimento' }, { id: 'com', label: 'Já atendidos' })
  if (canEdit) chips.push({ id: 'ocultos', label: 'Ocultos' })
  return chips
}

/** Remove acentos e caixa para comparação. */
export function normalizeSearch(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
}

/** Nome exibido do autor de um evento (admin usa o nome configurado). */
export function eventAuthorName(event: Pick<LeadEvent, 'actor_name' | 'actor_type'>, adminName: string): string {
  if (event.actor_type === 'admin') return adminName || event.actor_name
  return event.actor_name
}

/** Busca por nome, telefone (com ou sem máscara), pedido e autor do último registro. */
export function leadMatchesSearch(lead: LeadItem, search: string, adminName: string): boolean {
  const q = normalizeSearch(search)
  if (!q) return true
  const last = lead.eventos[0]
  const haystack = normalizeSearch(
    [lead.nome, lead.phone, lead.pedido, last ? eventAuthorName(last, adminName) : ''].join(' ')
  )
  if (haystack.includes(q)) return true
  const digits = q.replace(/\D/g, '')
  // Só compara dígitos quando a busca é essencialmente um telefone
  return digits.length >= 3 && digits.length === q.replace(/[\s()+-]/g, '').length && lead.phone.includes(digits)
}

/** Aplica chip + busca. Ocultos só aparecem no chip "Ocultos". */
export function filterLeads(
  leads: readonly LeadItem[],
  filter: LeadFilter,
  search: string,
  adminName: string
): LeadItem[] {
  return leads.filter((lead) => {
    if (filter === 'ocultos') {
      if (!lead.oculto) return false
    } else {
      if (lead.oculto) return false
      if (filter === 'sem' && lead.eventos.length > 0) return false
      if (filter === 'com' && lead.eventos.length === 0) return false
      if (filter.startsWith('p:') && lead.prioridade !== filter.slice(2)) return false
    }
    return leadMatchesSearch(lead, search, adminName)
  })
}

/** Card esmaecido quando o último status encerra o lead. */
export function isLeadDone(lead: Pick<LeadItem, 'eventos'>): boolean {
  const last = lead.eventos[0]
  return Boolean(last && LEAD_DONE_STATUSES.includes(last.status))
}

export type PriorityTone = 'p0' | 'p1' | 'p2' | 'other'

export function priorityTone(code: string): PriorityTone {
  if (code === '0' || code === '1' || code === '2') return `p${code}`
  return 'other'
}

export const PRIORITY_COLORS: Record<PriorityTone, string> = {
  p0: '#b42318',
  p1: '#c2410c',
  p2: '#2563eb',
  other: '#6b7280',
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Valor para <input type="datetime-local"> no fuso local: YYYY-MM-DDTHH:mm */
export function toLocalInputValue(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}`
}

/** dd/mm HH:mm no fuso local. */
export function formatShortDateTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** "agora", "há 5 min", "há 3 h", "há 2 dias", ou dd/mm/aaaa acima de 30 dias. */
export function formatRelativeTime(iso: string, now: number): string {
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return ''
  const diffMin = Math.floor((now - t) / 60_000)
  if (diffMin < 1) return 'agora'
  if (diffMin < 60) return `há ${diffMin} min`
  const diffH = Math.floor(diffMin / 60)
  if (diffH < 24) return `há ${diffH} h`
  const diffD = Math.floor(diffH / 24)
  if (diffD <= 30) return diffD === 1 ? 'há 1 dia' : `há ${diffD} dias`
  const d = new Date(t)
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`
}

// =============================================================================
// Histórico do card: contatos (eventos) + alterações de campos, mais recente primeiro
// =============================================================================

/** Fuso do histórico: sempre Brasília, independente do aparelho. */
export const LEAD_HISTORY_TIME_ZONE = 'America/Sao_Paulo'

const historyFormatter = new Intl.DateTimeFormat('pt-BR', {
  timeZone: LEAD_HISTORY_TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** dd/mm/aaaa HH:mm em America/Sao_Paulo. */
export function formatHistoryDateTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const parts = Object.fromEntries(historyFormatter.formatToParts(d).map((p) => [p.type, p.value]))
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`
}

export type LeadHistoryEntry =
  | { kind: 'evento'; id: string; at: string; event: LeadEvent }
  | { kind: 'alteracao'; id: string; at: string; change: LeadChange }

/** Junta eventos e alterações em ordem cronológica (mais recente primeiro). */
export function buildLeadHistory(lead: Pick<LeadItem, 'eventos'> & { alteracoes?: LeadChange[] }): LeadHistoryEntry[] {
  const entries: Array<LeadHistoryEntry & { tie: string }> = [
    ...lead.eventos.map((event) => ({ kind: 'evento' as const, id: `e:${event.id}`, at: event.occurred_at, tie: event.created_at, event })),
    ...(lead.alteracoes ?? []).map((change) => ({
      kind: 'alteracao' as const,
      id: `c:${change.id}`,
      at: change.changed_at,
      tie: change.changed_at,
      change,
    })),
  ]
  const time = (iso: string) => {
    const t = new Date(iso).getTime()
    return Number.isNaN(t) ? 0 : t
  }
  entries.sort((a, b) => time(b.at) - time(a.at) || time(b.tie) - time(a.tie))
  return entries.map(({ tie: _tie, ...entry }) => entry as LeadHistoryEntry)
}

/** Valor exibido em "campo: antes → depois". */
export function formatChangeValue(
  campo: LeadChange['campo'],
  value: string | null,
  prioridades: Record<string, string> = {}
): string {
  if (campo === 'oculto') return value === 'true' ? 'sim' : 'não'
  if (value === null || value === '') return campo === 'texto_pronto' ? '(padrão)' : '(vazio)'
  if (campo === 'prioridade' && Object.hasOwn(prioridades, value)) return prioridades[value]
  return value
}

/** "Prioridade: Mornos → Quentes" */
export function describeChange(change: LeadChange, prioridades: Record<string, string> = {}): string {
  const label = LEAD_FIELD_LABELS[change.campo] ?? change.campo
  return `${label}: ${formatChangeValue(change.campo, change.valor_anterior, prioridades)} → ${formatChangeValue(
    change.campo,
    change.valor_novo,
    prioridades
  )}`
}
