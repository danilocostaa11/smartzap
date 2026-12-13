/**
 * Acesso a dados do painel de leads (service role — ignora RLS).
 *
 * IMPORTANTE: lead_attendance_events é SÓ DE INCLUSÃO. Este módulo só expõe
 * leitura e insert para essa tabela (o banco também bloqueia UPDATE/DELETE via trigger).
 */
import { getSupabaseAdmin } from '@/lib/supabase'
import {
  DEFAULT_LEAD_BOARD_CONFIG,
  LEAD_BOARD_CONFIG_KEY,
  type LeadActorType,
  type LeadBoardConfig,
  type LeadChange,
  type LeadEvent,
  type LeadOrigin,
  type LeadStatus,
} from './constants'
import { phoneStorageVariants } from './phone'

export interface LeadBoardRow {
  phone: string
  nome: string
  prioridade: string
  pedido: string
  texto_pronto: string
  ultima: string | null
  oculto: boolean
  conversation_id: string | null
  origem: LeadOrigin
  created_at?: string
  updated_at?: string
  updated_by?: string | null
}

export interface LeadConversationRow {
  id: string
  phone: string
  handoff_summary: string | null
  last_message_preview: string | null
  last_message_at: string | null
  contact_name: string | null
}

export interface NewLeadEvent {
  lead_phone: string
  actor_name: string
  actor_type: LeadActorType
  attendant_token_id: string | null
  status: LeadStatus
  occurred_at: string
  note: string | null
  /** Próximo passo (opcional). Ausente/null = não informado. */
  next_step?: string | null
  import_hash?: string | null
}

/** Linha nova da trilha de alterações (lead_board_changes). */
export interface NewLeadChange {
  lead_phone: string
  campo: LeadChange['campo']
  valor_anterior: string | null
  valor_novo: string | null
  actor_name: string
  actor_type: LeadActorType
  attendant_token_id: string | null
  changed_at: string
}

export interface LeadRepo {
  getConfig(): Promise<LeadBoardConfig>
  saveConfig(config: LeadBoardConfig): Promise<void>
  listBoardRows(): Promise<LeadBoardRow[]>
  getBoardRow(phone: string): Promise<LeadBoardRow | null>
  getBoardRows(phones: string[]): Promise<LeadBoardRow[]>
  /** Insere ou atualiza (por phone) as linhas informadas. */
  upsertBoardRows(rows: Array<Partial<LeadBoardRow> & { phone: string; updated_by: string }>): Promise<void>
  /**
   * Controle otimista (edição no painel): atualiza SÓ se `updated_at` ainda for `expectedVersion`.
   * Devolve a linha gravada ou null se a versão mudou (outra pessoa salvou antes) / linha sumiu.
   */
  updateBoardRowIfVersion(
    phone: string,
    changes: Partial<LeadBoardRow> & { updated_by: string },
    expectedVersion: string
  ): Promise<LeadBoardRow | null>
  /** Cria a linha só se ainda não existir. null = já existia (corrida com outra sessão). */
  insertBoardRowIfAbsent(row: Partial<LeadBoardRow> & { phone: string; updated_by: string }): Promise<LeadBoardRow | null>
  listRecentConversations(sinceIso: string): Promise<LeadConversationRow[]>
  findConversationByPhone(phone: string): Promise<LeadConversationRow | null>
  listEvents(limit: number): Promise<LeadEvent[]>
  insertEvent(event: NewLeadEvent): Promise<LeadEvent>
  existingImportHashes(hashes: string[]): Promise<Set<string>>
  /** Insere eventos importados; duplicados (import_hash) são ignorados pelo banco. */
  insertImportEvents(events: NewLeadEvent[]): Promise<number>
  /** Trilha de alterações, mais recente primeiro. */
  listChanges(limit: number): Promise<LeadChange[]>
  /** Só inclusão (não existe update/delete da trilha). */
  insertChanges(changes: NewLeadChange[]): Promise<void>
}

export class LeadRepoUnavailableError extends Error {
  constructor() {
    super('Banco de dados indisponível')
  }
}

const BOARD_COLUMNS =
  'phone,nome,prioridade,pedido,texto_pronto,ultima,oculto,conversation_id,origem,created_at,updated_at,updated_by'
const EVENT_COLUMNS_BASE = 'id,lead_phone,actor_name,actor_type,status,occurred_at,note,created_at'
const EVENT_COLUMNS = `${EVENT_COLUMNS_BASE},next_step`
const CHANGE_COLUMNS = 'id,lead_phone,campo,valor_anterior,valor_novo,actor_name,actor_type,changed_at'

/**
 * Coluna/tabela ainda não existe (migração 20261213000000_lead_history.sql não aplicada):
 * a leitura segue funcionando sem próximo passo/trilha, em vez de derrubar o painel.
 */
export function isMissingSchemaError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === '42703' || code === '42P01' || code === 'PGRST204' || code === 'PGRST205'
}
const CHUNK = 200

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Lê o JSON de configuração, completando com o padrão e descartando lixo. */
export function parseLeadBoardConfig(raw: string | null | undefined): LeadBoardConfig {
  const cfg: LeadBoardConfig = {
    ...DEFAULT_LEAD_BOARD_CONFIG,
    prioridades: { ...DEFAULT_LEAD_BOARD_CONFIG.prioridades },
  }
  if (!raw) return cfg
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed && typeof parsed === 'object') {
      const pr = parsed.prioridades
      if (pr && typeof pr === 'object' && !Array.isArray(pr)) {
        const entries = Object.entries(pr as Record<string, unknown>)
          .filter(([k, v]) => k.length > 0 && k.length <= 20 && typeof v === 'string')
          .map(([k, v]) => [k, String(v).slice(0, 80)] as const)
        if (entries.length) cfg.prioridades = Object.fromEntries(entries)
      }
      for (const key of ['titulo', 'nota', 'prioridade_inbox', 'nome_admin'] as const) {
        const v = parsed[key]
        if (typeof v === 'string' && (v.trim() || key === 'nota')) cfg[key] = v.slice(0, 500)
      }
    }
  } catch {
    // JSON inválido → padrão
  }
  return cfg
}

/**
 * O PostgREST usa a união das chaves do lote como colunas e grava NULL nas ausentes.
 * Lotes com formatos diferentes devem ir em chamadas separadas.
 */
export function assertSameColumns(rows: Array<Record<string, unknown>>): void {
  if (rows.length < 2) return
  const key = (r: Record<string, unknown>) => Object.keys(r).sort().join(',')
  const first = key(rows[0])
  if (rows.some((r) => key(r) !== first)) throw new Error('upsertBoardRows: lote com colunas diferentes')
}

/**
 * Novo updated_at para um update condicional: agora, garantindo que seja diferente da
 * versão anterior (duas gravações no mesmo milissegundo não podem ter a mesma versão).
 */
export function nextUpdatedAt(previous: string | null | undefined, now = Date.now()): string {
  const prev = previous ? new Date(previous).getTime() : NaN
  const t = Number.isNaN(prev) ? now : Math.max(now, prev + 1)
  return new Date(t).toISOString()
}

type SupabaseAdmin = NonNullable<ReturnType<typeof getSupabaseAdmin>>

function mapConversation(row: Record<string, unknown>): LeadConversationRow {
  const contact = row.contact as { name?: string | null } | null | undefined
  return {
    id: String(row.id),
    phone: String(row.phone ?? ''),
    handoff_summary: (row.handoff_summary as string | null) ?? null,
    last_message_preview: (row.last_message_preview as string | null) ?? null,
    last_message_at: (row.last_message_at as string | null) ?? null,
    contact_name: contact?.name ? String(contact.name) : null,
  }
}

const CONVERSATION_SELECT =
  'id,phone,handoff_summary,last_message_preview,last_message_at,created_at,contact:contacts(name)'

export function createSupabaseLeadRepo(db: SupabaseAdmin): LeadRepo {
  return {
    async getConfig() {
      const { data, error } = await db.from('settings').select('value').eq('key', LEAD_BOARD_CONFIG_KEY).maybeSingle()
      if (error) throw error
      return parseLeadBoardConfig((data as { value?: string } | null)?.value)
    },

    async saveConfig(config) {
      const { error } = await db
        .from('settings')
        .upsert(
          { key: LEAD_BOARD_CONFIG_KEY, value: JSON.stringify(config), updated_at: new Date().toISOString() },
          { onConflict: 'key' }
        )
      if (error) throw error
    },

    async listBoardRows() {
      const { data, error } = await db.from('lead_board').select(BOARD_COLUMNS).order('updated_at', { ascending: false }).limit(5000)
      if (error) throw error
      return (data ?? []) as LeadBoardRow[]
    },

    async getBoardRow(phone) {
      const { data, error } = await db.from('lead_board').select(BOARD_COLUMNS).eq('phone', phone).maybeSingle()
      if (error) throw error
      return (data as LeadBoardRow | null) ?? null
    },

    async getBoardRows(phones) {
      const out: LeadBoardRow[] = []
      for (const part of chunks(phones)) {
        const { data, error } = await db.from('lead_board').select(BOARD_COLUMNS).in('phone', part)
        if (error) throw error
        out.push(...((data ?? []) as LeadBoardRow[]))
      }
      return out
    },

    async upsertBoardRows(rows) {
      assertSameColumns(rows)
      const now = new Date().toISOString()
      for (const part of chunks(rows)) {
        const { error } = await db
          .from('lead_board')
          .upsert(part.map((r) => ({ ...r, updated_at: now })), { onConflict: 'phone' })
        if (error) throw error
      }
    },

    async updateBoardRowIfVersion(phone, changes, expectedVersion) {
      const nextVersion = nextUpdatedAt(expectedVersion)
      const { data, error } = await db
        .from('lead_board')
        .update({ ...changes, updated_at: nextVersion })
        .eq('phone', phone)
        .eq('updated_at', expectedVersion)
        .select(BOARD_COLUMNS)
      if (error) throw error
      const row = (data ?? [])[0] as LeadBoardRow | undefined
      return row ?? null
    },

    async insertBoardRowIfAbsent(row) {
      const { data, error } = await db
        .from('lead_board')
        .insert({ ...row, updated_at: new Date().toISOString() })
        .select(BOARD_COLUMNS)
        .single()
      if (error) {
        if ((error as { code?: string }).code === '23505') return null // já existe
        throw error
      }
      return data as LeadBoardRow
    },

    async listRecentConversations(sinceIso) {
      const { data, error } = await db
        .from('inbox_conversations')
        .select(CONVERSATION_SELECT)
        .gte('last_message_at', sinceIso)
        .order('last_message_at', { ascending: false })
        .limit(2000)
      if (error) throw error
      return ((data ?? []) as Record<string, unknown>[]).map(mapConversation)
    },

    async findConversationByPhone(phone) {
      const { data, error } = await db
        .from('inbox_conversations')
        .select(CONVERSATION_SELECT)
        .in('phone', phoneStorageVariants(phone))
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .limit(1)
      if (error) throw error
      const row = (data ?? [])[0] as Record<string, unknown> | undefined
      return row ? mapConversation(row) : null
    },

    async listEvents(limit) {
      const query = (columns: string) =>
        db
          .from('lead_attendance_events')
          .select(columns)
          .order('occurred_at', { ascending: false })
          .order('created_at', { ascending: false })
          .limit(limit)
      let { data, error } = await query(EVENT_COLUMNS)
      if (error && isMissingSchemaError(error)) ({ data, error } = await query(EVENT_COLUMNS_BASE))
      if (error) throw error
      return (data ?? []) as unknown as LeadEvent[]
    },

    async insertEvent(event) {
      // Sem próximo passo não envia a coluna (funciona mesmo antes da migração nova).
      const { next_step, ...rest } = event
      const payload = next_step ? { ...rest, next_step } : rest
      const columns = next_step ? EVENT_COLUMNS : EVENT_COLUMNS_BASE
      const { data, error } = await db.from('lead_attendance_events').insert(payload).select(columns).single()
      if (error) throw error
      return data as unknown as LeadEvent
    },

    async listChanges(limit) {
      const { data, error } = await db
        .from('lead_board_changes')
        .select(CHANGE_COLUMNS)
        .order('changed_at', { ascending: false })
        .limit(limit)
      if (error) {
        if (isMissingSchemaError(error)) return []
        throw error
      }
      return (data ?? []) as LeadChange[]
    },

    async insertChanges(changes) {
      for (const part of chunks(changes)) {
        const { error } = await db.from('lead_board_changes').insert(part)
        if (error) throw error
      }
    },

    async existingImportHashes(hashes) {
      const found = new Set<string>()
      for (const part of chunks(hashes)) {
        const { data, error } = await db.from('lead_attendance_events').select('import_hash').in('import_hash', part)
        if (error) throw error
        for (const r of (data ?? []) as Array<{ import_hash: string | null }>) if (r.import_hash) found.add(r.import_hash)
      }
      return found
    },

    async insertImportEvents(events) {
      let inserted = 0
      for (const part of chunks(events)) {
        const { data, error } = await db
          .from('lead_attendance_events')
          .upsert(part, { onConflict: 'import_hash', ignoreDuplicates: true })
          .select('id')
        if (error) throw error
        inserted += (data ?? []).length
      }
      return inserted
    },
  }
}

/** Repo padrão das rotas. Lança LeadRepoUnavailableError sem Supabase configurado. */
export function getLeadRepo(): LeadRepo {
  const db = getSupabaseAdmin()
  if (!db) throw new LeadRepoUnavailableError()
  return createSupabaseLeadRepo(db)
}
