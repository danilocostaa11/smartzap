/**
 * Repo em memória do painel de leads (testes). Simula o índice único de
 * import_hash (ON CONFLICT DO NOTHING) e NÃO tem update/delete de eventos nem da
 * trilha de alterações — igual ao repo real. As linhas guardadas são congeladas
 * (Object.freeze), como o trigger "somente inclusão" do banco.
 */
import { DEFAULT_LEAD_BOARD_CONFIG, type LeadBoardConfig, type LeadChange, type LeadEvent } from '@/lib/leads/constants'
import {
  assertSameColumns,
  nextUpdatedAt,
  type LeadBoardRow,
  type LeadConversationRow,
  type LeadRepo,
  type NewLeadChange,
  type NewLeadEvent,
} from '@/lib/leads/repo'

export interface InMemoryLeadRepo extends LeadRepo {
  state: {
    config: LeadBoardConfig
    rows: Map<string, LeadBoardRow>
    conversations: LeadConversationRow[]
    events: Array<LeadEvent & { import_hash: string | null; attendant_token_id: string | null }>
    changes: Array<LeadChange & { attendant_token_id: string | null }>
  }
}

let seq = 0

export function createInMemoryLeadRepo(init?: {
  config?: Partial<LeadBoardConfig>
  rows?: LeadBoardRow[]
  conversations?: LeadConversationRow[]
}): InMemoryLeadRepo {
  const state: InMemoryLeadRepo['state'] = {
    config: { ...DEFAULT_LEAD_BOARD_CONFIG, ...(init?.config ?? {}) },
    rows: new Map(
      (init?.rows ?? []).map((r) => [r.phone, { updated_at: '2026-12-01T12:00:00.000Z', ...r }])
    ),
    conversations: [...(init?.conversations ?? [])],
    events: [],
    changes: [],
  }

  const toEvent = (e: NewLeadEvent) => Object.freeze({
    id: `ev_${++seq}`,
    lead_phone: e.lead_phone,
    actor_name: e.actor_name,
    actor_type: e.actor_type,
    attendant_token_id: e.attendant_token_id,
    status: e.status,
    occurred_at: e.occurred_at,
    note: e.note,
    next_step: e.next_step ?? null,
    created_at: new Date().toISOString(),
    import_hash: e.import_hash ?? null,
  })

  return {
    state,
    async getConfig() {
      return { ...state.config, prioridades: { ...state.config.prioridades } }
    },
    async saveConfig(config) {
      state.config = { ...config }
    },
    async listBoardRows() {
      return [...state.rows.values()].map((r) => ({ ...r }))
    },
    async getBoardRow(phone) {
      const r = state.rows.get(phone)
      return r ? { ...r } : null
    },
    async getBoardRows(phones) {
      return phones.flatMap((p) => (state.rows.has(p) ? [{ ...state.rows.get(p)! }] : []))
    },
    async upsertBoardRows(rows) {
      assertSameColumns(rows) // igual ao repo real (PostgREST preencheria NULL nas colunas ausentes)
      for (const r of rows) {
        const prev = state.rows.get(r.phone)
        const updated_at = nextUpdatedAt(prev?.updated_at)
        state.rows.set(r.phone, {
          nome: '',
          prioridade: '2',
          pedido: '',
          texto_pronto: '',
          ultima: null,
          oculto: false,
          conversation_id: null,
          origem: 'importado',
          ...(prev ?? {}),
          ...r,
          updated_at,
        } as LeadBoardRow)
      }
    },
    async updateBoardRowIfVersion(phone, changes, expectedVersion) {
      const prev = state.rows.get(phone)
      if (!prev || prev.updated_at !== expectedVersion) return null
      const next = { ...prev, ...changes, phone, updated_at: nextUpdatedAt(prev.updated_at) } as LeadBoardRow
      state.rows.set(phone, next)
      return { ...next }
    },
    async insertBoardRowIfAbsent(row) {
      if (state.rows.has(row.phone)) return null
      const next = {
        nome: '',
        prioridade: '2',
        pedido: '',
        texto_pronto: '',
        ultima: null,
        oculto: false,
        conversation_id: null,
        origem: 'importado',
        ...row,
        updated_at: nextUpdatedAt(null),
      } as LeadBoardRow
      state.rows.set(row.phone, next)
      return { ...next }
    },
    async listRecentConversations(sinceIso) {
      return state.conversations.filter((c) => (c.last_message_at || '') >= sinceIso)
    },
    async findConversationByPhone(phone) {
      const digits = (p: string) => p.replace(/\D/g, '')
      return state.conversations.find((c) => digits(c.phone) === phone) ?? null
    },
    async listEvents(limit) {
      return [...state.events].sort((a, b) => b.occurred_at.localeCompare(a.occurred_at)).slice(0, limit)
    },
    async insertEvent(e) {
      const ev = toEvent(e)
      state.events.push(ev)
      return ev
    },
    async existingImportHashes(hashes) {
      const have = new Set(state.events.map((e) => e.import_hash).filter(Boolean) as string[])
      return new Set(hashes.filter((h) => have.has(h)))
    },
    async listChanges(limit) {
      return [...state.changes].sort((a, b) => b.changed_at.localeCompare(a.changed_at)).slice(0, limit)
    },
    async insertChanges(changes: NewLeadChange[]) {
      for (const c of changes) state.changes.push(Object.freeze({ id: `ch_${++seq}`, ...c }))
    },
    async insertImportEvents(events) {
      let n = 0
      for (const e of events) {
        if (e.import_hash && state.events.some((x) => x.import_hash === e.import_hash)) continue
        state.events.push(toEvent(e))
        n++
      }
      return n
    },
  }
}
