/**
 * Regras de negócio do painel de leads (usadas pelas rotas /api/leads/*).
 * Recebem o repo por parâmetro para serem testáveis sem banco.
 */
import { createHash } from 'node:crypto'
import { getHandoffAlertConfig } from '@/lib/handoff/handoff-alert-config'
import type { RequestActor } from '@/lib/attendant-auth'
import { buildLeadList, defaultInboxText, inboxDefaults } from './board'
import {
  LEAD_INBOX_WINDOW_DAYS,
  isLeadStatus,
  type LeadBoardConfig,
  type LeadBoardResponse,
  type LeadEvent,
  type LeadImportResult,
  type LeadItem,
  type LeadStatus,
} from './constants'
import { normalizeLeadPhone } from './phone'
import type { LeadBoardRow, LeadRepo, NewLeadEvent } from './repo'

export const MAX_EVENTS_LOADED = 5000
export const MAX_IMPORT_LEADS = 3000

/** Telefone do dono (canônico) — excluído do painel. */
export function getOwnerPhone(): string | null {
  return getHandoffAlertConfig().ownerPhone
}

function sinceIso(days = LEAD_INBOX_WINDOW_DAYS): string {
  return new Date(Date.now() - days * 24 * 3600 * 1000).toISOString()
}

export function viewerOf(actor: RequestActor, config: LeadBoardConfig) {
  return actor.kind === 'admin'
    ? { kind: 'admin' as const, name: config.nome_admin, canEdit: true }
    : { kind: 'atendente' as const, name: actor.name, canEdit: false }
}

export async function getBoard(repo: LeadRepo, actor: RequestActor): Promise<LeadBoardResponse> {
  const [config, rows, conversations, events] = await Promise.all([
    repo.getConfig(),
    repo.listBoardRows(),
    repo.listRecentConversations(sinceIso()),
    repo.listEvents(MAX_EVENTS_LOADED),
  ])
  const leads = buildLeadList({
    rows,
    conversations,
    events,
    config,
    ownerPhone: getOwnerPhone(),
    includeHidden: actor.kind === 'admin',
  })
  return { viewer: viewerOf(actor, config), config, leads, generated_at: new Date().toISOString() }
}

export class LeadNotFoundError extends Error {
  constructor() {
    super('Lead não encontrado')
  }
}

/**
 * Lead existe para este ator? (linha no board — não oculta para atendente —
 * ou conversa no inbox). O dono nunca é lead.
 */
async function leadExistsFor(repo: LeadRepo, phone: string, actor: RequestActor): Promise<boolean> {
  const owner = getOwnerPhone()
  if (owner && normalizeLeadPhone(owner) === phone) return false
  const row = await repo.getBoardRow(phone)
  if (row) return actor.kind === 'admin' || !row.oculto
  return (await repo.findConversationByPhone(phone)) !== null
}

export interface RegisterEventInput {
  lead_phone: string
  status: LeadStatus
  occurred_at?: string
  note?: string
}

export async function registerEvent(repo: LeadRepo, actor: RequestActor, input: RegisterEventInput): Promise<LeadEvent> {
  const phone = normalizeLeadPhone(input.lead_phone)
  if (!phone || !(await leadExistsFor(repo, phone, actor))) throw new LeadNotFoundError()
  const note = (input.note || '').trim()
  // Nome SEMPRE do servidor: token (atendente) ou "admin" — nunca do corpo da requisição.
  return repo.insertEvent({
    lead_phone: phone,
    actor_name: actor.kind === 'attendant' ? actor.name.slice(0, 120) : 'admin',
    actor_type: actor.kind === 'attendant' ? 'atendente' : 'admin',
    attendant_token_id: actor.kind === 'attendant' ? actor.id : null,
    status: input.status,
    occurred_at: input.occurred_at ? new Date(input.occurred_at).toISOString() : new Date().toISOString(),
    note: note || null,
  })
}

export interface PatchLeadInput {
  nome?: string
  prioridade?: string
  pedido?: string
  texto_pronto?: string
  oculto?: boolean
}

/** Só admin (a rota garante). Cria a linha se o lead veio do inbox. */
export async function patchLead(repo: LeadRepo, rawPhone: string, input: PatchLeadInput): Promise<LeadBoardRow> {
  const phone = normalizeLeadPhone(rawPhone)
  if (!phone) throw new LeadNotFoundError()
  const owner = getOwnerPhone()
  if (owner && normalizeLeadPhone(owner) === phone) throw new LeadNotFoundError()

  const existing = await repo.getBoardRow(phone)
  let base: Partial<LeadBoardRow>
  if (existing) {
    base = {}
  } else {
    const conv = await repo.findConversationByPhone(phone)
    if (!conv) throw new LeadNotFoundError()
    const config = await repo.getConfig()
    const d = inboxDefaults(conv, config)
    base = {
      nome: conv.contact_name || '',
      prioridade: d.prioridade,
      pedido: d.pedido,
      texto_pronto: defaultInboxText(conv.contact_name),
      ultima: null,
      oculto: false,
      conversation_id: conv.id,
      origem: 'inbox',
    }
  }

  const changes: Partial<LeadBoardRow> = {}
  if (input.nome !== undefined) changes.nome = input.nome.trim()
  if (input.prioridade !== undefined) changes.prioridade = input.prioridade.trim()
  if (input.pedido !== undefined) changes.pedido = input.pedido.trim()
  if (input.texto_pronto !== undefined) changes.texto_pronto = input.texto_pronto.trim()
  if (input.oculto !== undefined) changes.oculto = input.oculto

  await repo.upsertBoardRows([{ ...base, ...changes, phone, updated_by: 'admin' }])
  const saved = await repo.getBoardRow(phone)
  if (!saved) throw new LeadNotFoundError()
  return saved
}

// =============================================================================
// Importação (formato do gerador do painel HTML)
// =============================================================================

/** Status antigos do gerador → status atuais. */
export function mapImportedStatus(raw: string): { status: LeadStatus; detail: string | null } | null {
  const s = raw.trim()
  if (!s) return null
  if (isLeadStatus(s)) return { status: s, detail: null }
  const lower = s.toLowerCase()
  if (lower.startsWith('atendido')) return { status: 'Atendido', detail: s }
  if (lower.startsWith('proposta')) return { status: 'Proposta', detail: s }
  if (lower.startsWith('chamado')) return { status: 'Chamado, sem resposta', detail: s }
  const exact = (['Visita agendada', 'Visitou', 'Vendido', 'Sem interesse', 'Número errado'] as const).find(
    (v) => v.toLowerCase() === lower
  )
  return exact ? { status: exact, detail: null } : null
}

/** Data do gerador (AAAA-MM-DD) → meio-dia em Brasília. Aceita ISO completo. */
export function importedOccurredAt(data: unknown): string | null {
  if (typeof data !== 'string' || !data.trim()) return null
  const d = data.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const t = new Date(`${d}T12:00:00-03:00`)
    return Number.isNaN(t.getTime()) ? null : t.toISOString()
  }
  const t = new Date(d)
  return Number.isNaN(t.getTime()) ? null : t.toISOString()
}

export function importHash(phone: string, a: { corretor: string; status: string; data: string; obs: string }): string {
  return createHash('sha256')
    .update(['v1', phone, a.corretor.trim(), a.status.trim(), a.data.trim(), a.obs.trim()].join('\u001f'))
    .digest('hex')
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '')

export interface ImportPayload {
  projeto?: unknown
  titulo?: unknown
  atualizado?: unknown
  prioridades?: unknown
  nota?: unknown
  leads?: unknown
}

export class ImportFormatError extends Error {}

export async function importLeads(repo: LeadRepo, payload: ImportPayload): Promise<LeadImportResult> {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.leads)) {
    throw new ImportFormatError('JSON fora do formato do gerador (falta "leads")')
  }
  const items = payload.leads as unknown[]
  if (items.length > MAX_IMPORT_LEADS) throw new ImportFormatError(`Máximo de ${MAX_IMPORT_LEADS} leads por importação`)

  const result: LeadImportResult = { criados: 0, atualizados: 0, eventos_novos: 0, ignorados: 0, erros: [] }
  const owner = getOwnerPhone()
  const ownerKey = owner ? normalizeLeadPhone(owner) : null

  const rows = new Map<string, Partial<LeadBoardRow> & { phone: string; updated_by: string }>()
  const events = new Map<string, NewLeadEvent>()

  items.forEach((item, idx) => {
    const linha = idx + 1
    if (!item || typeof item !== 'object') {
      result.erros.push({ linha, erro: 'Item inválido' })
      return
    }
    const l = item as Record<string, unknown>
    const phone = normalizeLeadPhone(l.telefone as string)
    if (!phone) {
      result.erros.push({ linha, erro: 'Telefone inválido' })
      return
    }
    if (phone === ownerKey) {
      result.ignorados++
      return
    }
    if (rows.has(phone)) {
      result.erros.push({ linha, erro: 'Telefone repetido no arquivo (mantida a primeira ocorrência)' })
      return
    }
    const prioridade = str(l.prioridade, 20) || '2'
    rows.set(phone, {
      phone,
      nome: str(l.lead, 200),
      prioridade,
      pedido: str(l.pedido, 2000),
      texto_pronto: str(l.texto, 4000),
      ultima: str(l.ultima, 500) || null,
      updated_by: 'admin (importação)',
    })

    const at = l.atendimento
    if (at && typeof at === 'object') {
      const a = at as Record<string, unknown>
      const raw = { corretor: str(a.corretor, 120), status: str(a.status, 120), data: str(a.data, 40), obs: str(a.obs, 1500) }
      if (!raw.status) return // atendimento vazio
      const mapped = mapImportedStatus(raw.status)
      if (!mapped) {
        result.erros.push({ linha, erro: `Status de atendimento desconhecido: ${raw.status.slice(0, 60)}` })
        return
      }
      const hash = importHash(phone, raw)
      const noteParts = [mapped.detail ? `[${mapped.detail}]` : '', raw.obs].filter(Boolean)
      events.set(hash, {
        lead_phone: phone,
        actor_name: raw.corretor || 'importado',
        actor_type: 'importado',
        attendant_token_id: null,
        status: mapped.status,
        occurred_at: importedOccurredAt(raw.data) ?? new Date().toISOString(),
        note: noteParts.join(' ') || null,
        import_hash: hash,
      })
    }
  })

  // Leads: criados x atualizados (oculto/origem/conversation_id existentes são preservados)
  const phones = [...rows.keys()]
  const existing = new Set((await repo.getBoardRows(phones)).map((r) => r.phone))
  // Inserções e atualizações em chamadas SEPARADAS: o PostgREST monta as colunas pela união
  // das chaves do lote e preencheria com NULL as ausentes (quebraria NOT NULL ou, pior,
  // reverteria `oculto`). Atualização nunca envia origem/oculto/conversation_id.
  const toUpdate = phones.filter((p) => existing.has(p)).map((p) => rows.get(p)!)
  const toInsert = phones
    .filter((p) => !existing.has(p))
    .map((p) => ({ ...rows.get(p)!, origem: 'importado' as const, oculto: false }))
  result.atualizados = toUpdate.length
  result.criados = toInsert.length
  if (toInsert.length) await repo.upsertBoardRows(toInsert)
  if (toUpdate.length) await repo.upsertBoardRows(toUpdate)

  // Eventos: só os import_hash ainda não gravados
  const hashes = [...events.keys()]
  const already = hashes.length ? await repo.existingImportHashes(hashes) : new Set<string>()
  const fresh = hashes.filter((h) => !already.has(h)).map((h) => events.get(h)!)
  result.ignorados += hashes.length - fresh.length
  if (fresh.length) {
    const inserted = await repo.insertImportEvents(fresh)
    result.eventos_novos = inserted
    result.ignorados += fresh.length - inserted // corrida: outro import gravou antes
  }

  // Configuração: prioridades/título/nota do arquivo
  const config = await repo.getConfig()
  const next: LeadBoardConfig = { ...config }
  if (payload.prioridades && typeof payload.prioridades === 'object' && !Array.isArray(payload.prioridades)) {
    const entries = Object.entries(payload.prioridades as Record<string, unknown>)
      .filter(([k, v]) => k && k.length <= 20 && typeof v === 'string' && v.trim())
      .map(([k, v]) => [k, String(v).trim().slice(0, 80)] as const)
    if (entries.length) next.prioridades = Object.fromEntries(entries)
  }
  const titulo = str(payload.titulo, 200)
  if (titulo) next.titulo = titulo
  if (typeof payload.nota === 'string') next.nota = payload.nota.trim().slice(0, 500)
  await repo.saveConfig(next)

  return result
}

export type { LeadItem }
