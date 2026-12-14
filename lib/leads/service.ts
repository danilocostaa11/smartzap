/**
 * Regras de negócio do painel de leads (usadas pelas rotas /api/leads/*).
 * Recebem o repo por parâmetro para serem testáveis sem banco.
 */
import { createHash } from 'node:crypto'
import { getHandoffAlertConfig } from '@/lib/handoff/handoff-alert-config'
import type { RequestActor } from '@/lib/attendant-auth'
import { buildLeadList, inboxDefaults } from './board'
import { IMPORT_EDITOR, MANUAL_EDITOR, isCustomLeadText, isLegacyDefaultText, rowLeadTextTemplate } from './message'
import {
  LEAD_INBOX_WINDOW_DAYS,
  LEAD_NEXT_STEP_MAX,
  LEAD_TRACKED_FIELDS,
  isLeadStatus,
  type LeadBoardConfig,
  type LeadBoardResponse,
  type LeadEvent,
  type LeadImportResult,
  type LeadItem,
  type LeadStatus,
} from './constants'
import { normalizeLeadPhone } from './phone'
import type { LeadBoardRow, LeadRepo, NewLeadChange, NewLeadEvent } from './repo'

export const MAX_EVENTS_LOADED = 5000
export const MAX_CHANGES_LOADED = 5000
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
  const isAdmin = actor.kind === 'admin'
  const [config, rows, conversations, events, changes] = await Promise.all([
    repo.getConfig(),
    repo.listBoardRows(),
    repo.listRecentConversations(sinceIso()),
    repo.listEvents(MAX_EVENTS_LOADED),
    // Trilha de alterações: só o gestor (admin) consulta; atendente vê o histórico de contatos como antes.
    isAdmin ? repo.listChanges(MAX_CHANGES_LOADED) : Promise.resolve([]),
  ])
  const leads = buildLeadList({
    rows,
    conversations,
    events,
    changes,
    config,
    ownerPhone: getOwnerPhone(),
    includeHidden: actor.kind === 'admin',
  })
  return {
    viewer: viewerOf(actor, config),
    config,
    leads,
    generated_at: new Date().toISOString(),
    // Contrato do texto padrão (lib/leads/message.ts) ativo: aditivo, para o importador/clientes.
    padraoPandora: true,
  }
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
  /** Próximo passo combinado (opcional, até LEAD_NEXT_STEP_MAX). */
  next_step?: string
}

/** Autor SEMPRE derivado do acesso (token do atendente ou sessão admin) — nunca do corpo da requisição. */
export function actorFields(actor: RequestActor): Pick<NewLeadEvent, 'actor_name' | 'actor_type' | 'attendant_token_id'> {
  return actor.kind === 'attendant'
    ? { actor_name: actor.name.slice(0, 120) || 'atendente', actor_type: 'atendente', attendant_token_id: actor.id }
    : { actor_name: 'admin', actor_type: 'admin', attendant_token_id: null }
}

/** Autor das alterações feitas pela importação. */
export const IMPORT_ACTOR = { actor_name: 'importado', actor_type: 'importado', attendant_token_id: null } as const

export async function registerEvent(repo: LeadRepo, actor: RequestActor, input: RegisterEventInput): Promise<LeadEvent> {
  const phone = normalizeLeadPhone(input.lead_phone)
  if (!phone || !(await leadExistsFor(repo, phone, actor))) throw new LeadNotFoundError()
  const note = (input.note || '').trim()
  const nextStep = (input.next_step || '').trim().slice(0, LEAD_NEXT_STEP_MAX)
  // Nome SEMPRE do servidor: token (atendente) ou "admin" — nunca do corpo da requisição.
  return repo.insertEvent({
    lead_phone: phone,
    ...actorFields(actor),
    status: input.status,
    occurred_at: input.occurred_at ? new Date(input.occurred_at).toISOString() : new Date().toISOString(),
    note: note || null,
    ...(nextStep ? { next_step: nextStep } : {}),
  })
}

export interface PatchLeadInput {
  nome?: string
  prioridade?: string
  pedido?: string
  texto_pronto?: string
  oculto?: boolean
  /**
   * Versão que a tela tinha ao abrir a edição (LeadItem.versao = updated_at; null = lead
   * do inbox ainda sem linha). Se informada e diferente da atual → LeadConflictError (409),
   * sem gravar. Ausente = comportamento antigo (última gravação vence), para clientes antigos.
   */
  versao?: string | null
}

/** Quem grava pelo painel (edição manual) e pela importação — definidos em ./message (reexportados). */
export { IMPORT_EDITOR, MANUAL_EDITOR }

/** Estado atual devolvido no 409 para a tela mostrar o que mudou. */
export interface LeadConflictState {
  phone: string
  nome: string
  prioridade: string
  pedido: string
  texto_modelo: string
  oculto: boolean
  versao: string | null
  updated_at: string | null
  updated_by: string | null
}

export class LeadConflictError extends Error {
  constructor(public current: LeadConflictState | null) {
    super('Este lead foi alterado por outra pessoa enquanto você editava. Nada foi sobrescrito: confira os valores atuais e salve de novo.')
  }
}

// =============================================================================
// Trilha de alterações (lead_board_changes — só inclusão)
// =============================================================================

const CHANGE_VALUE_MAX = 4000

function changeValue(v: unknown): string | null {
  if (v === undefined || v === null) return null
  return String(v).slice(0, CHANGE_VALUE_MAX)
}

/**
 * Campos rastreados que mudaram de `before` para `after` (só os presentes em `after`).
 * `before` null = linha ainda não existia (valor anterior = padrão do inbox informado).
 */
export function diffLeadFields(
  phone: string,
  before: Partial<LeadBoardRow> | null,
  after: Partial<LeadBoardRow>,
  who: Pick<NewLeadChange, 'actor_name' | 'actor_type' | 'attendant_token_id'>,
  changedAt = new Date().toISOString()
): NewLeadChange[] {
  const out: NewLeadChange[] = []
  for (const campo of LEAD_TRACKED_FIELDS) {
    if (!(campo in after) || after[campo] === undefined) continue
    const antes = changeValue(before?.[campo])
    const depois = changeValue(after[campo])
    if ((antes ?? '') === (depois ?? '')) continue
    out.push({ lead_phone: phone, campo, valor_anterior: antes, valor_novo: depois, ...who, changed_at: changedAt })
  }
  return out
}

/**
 * Grava a trilha DEPOIS que a alteração foi salva. Não é transacional com o lead_board:
 * se a gravação da trilha falhar, o lead fica salvo e o erro vai para o log (não
 * devolvemos erro para a tela não tentar salvar de novo e cair em 409).
 */
async function recordChanges(repo: LeadRepo, changes: NewLeadChange[], scope: string): Promise<void> {
  if (!changes.length) return
  try {
    await repo.insertChanges(changes)
  } catch (error) {
    console.error(`[leads] trilha de alterações (${scope}) não gravada:`, error)
  }
}

function conflictState(row: LeadBoardRow): LeadConflictState {
  return {
    phone: row.phone,
    nome: row.nome,
    prioridade: row.prioridade,
    pedido: row.pedido,
    texto_modelo: rowLeadTextTemplate(row),
    oculto: row.oculto,
    versao: row.updated_at ?? null,
    updated_at: row.updated_at ?? null,
    updated_by: row.updated_by ?? null,
  }
}

const ADMIN_ACTOR: RequestActor = { kind: 'admin', via: 'session' }

/**
 * Só admin (a rota garante). Cria a linha se o lead veio do inbox.
 * Cada campo que mudou vira uma linha na trilha com o autor do acesso (`actor`).
 */
export async function patchLead(
  repo: LeadRepo,
  rawPhone: string,
  input: PatchLeadInput,
  actor: RequestActor = ADMIN_ACTOR
): Promise<LeadBoardRow> {
  const phone = normalizeLeadPhone(rawPhone)
  if (!phone) throw new LeadNotFoundError()
  const owner = getOwnerPhone()
  if (owner && normalizeLeadPhone(owner) === phone) throw new LeadNotFoundError()

  const changes: Partial<LeadBoardRow> = {}
  if (input.nome !== undefined) changes.nome = input.nome.trim()
  if (input.prioridade !== undefined) changes.prioridade = input.prioridade.trim()
  if (input.pedido !== undefined) changes.pedido = input.pedido.trim()
  if (input.texto_pronto !== undefined) changes.texto_pronto = normalizeSavedText(input.texto_pronto)
  if (input.oculto !== undefined) changes.oculto = input.oculto

  const who = actorFields(actor)
  const track = async (before: Partial<LeadBoardRow> | null, saved: LeadBoardRow) => {
    // Só os campos enviados nesta edição; compara com o que estava gravado antes.
    const after = Object.fromEntries(Object.keys(changes).map((k) => [k, saved[k as keyof LeadBoardRow]]))
    // Texto não personalizado (importado/legado/padrão) era exibido como o padrão: "antes" = ''.
    const base =
      before && before.texto_pronto !== undefined && !isCustomLeadText({ texto_pronto: before.texto_pronto, updated_by: before.updated_by })
        ? { ...before, texto_pronto: '' }
        : before
    await recordChanges(repo, diffLeadFields(phone, base, after as Partial<LeadBoardRow>, who), 'PATCH')
    return saved
  }

  const existing = await repo.getBoardRow(phone)
  const checkVersion = input.versao !== undefined

  if (existing) {
    const changesFor = withManualText(existing, changes, input)
    if (!checkVersion) {
      await repo.upsertBoardRows([{ ...changesFor, phone, updated_by: MANUAL_EDITOR }])
      const saved = await repo.getBoardRow(phone)
      if (!saved) throw new LeadNotFoundError()
      return track(existing, saved)
    }
    if (typeof input.versao !== 'string' || existing.updated_at !== input.versao) throw new LeadConflictError(conflictState(existing))
    const saved = await repo.updateBoardRowIfVersion(phone, { ...changesFor, updated_by: MANUAL_EDITOR }, input.versao)
    if (saved) return track(existing, saved)
    const now = await repo.getBoardRow(phone)
    throw new LeadConflictError(now ? conflictState(now) : null)
  }

  // Lead do inbox (sem linha): cria a linha com os padrões + alterações.
  if (checkVersion && input.versao !== null) throw new LeadNotFoundError()
  const conv = await repo.findConversationByPhone(phone)
  if (!conv) throw new LeadNotFoundError()
  const config = await repo.getConfig()
  const d = inboxDefaults(conv, config)
  const defaults = {
    nome: conv.contact_name || '',
    prioridade: d.prioridade,
    pedido: d.pedido,
    texto_pronto: '', // vazio = padrão (aplicado na leitura)
    ultima: null,
    oculto: false,
  }
  const row = {
    ...defaults,
    conversation_id: conv.id,
    origem: 'inbox' as const,
    ...changes,
    phone,
    updated_by: MANUAL_EDITOR,
  }
  const created = await repo.insertBoardRowIfAbsent(row)
  // "Antes" = o que o painel mostrava para o lead do inbox (padrões).
  if (created) return track(defaults, created)
  // Outra sessão criou a linha no meio do caminho.
  const now = await repo.getBoardRow(phone)
  if (!checkVersion && now) {
    await repo.upsertBoardRows([{ ...withManualText(now, changes, input), phone, updated_by: MANUAL_EDITOR }])
    const saved = await repo.getBoardRow(phone)
    return saved ? track(now, saved) : now
  }
  throw new LeadConflictError(now ? conflictState(now) : null)
}

/**
 * A linha vai passar a ser "editada à mão" (updated_by = MANUAL_EDITOR). Se ela NÃO era manual e o
 * input não traz `texto_pronto`, grava `texto_pronto: ''` junto: o texto que veio da importação
 * não pode virar personalizado só porque o admin mudou nome/prioridade/pedido/oculto.
 */
function withManualText(
  row: LeadBoardRow,
  changes: Partial<LeadBoardRow>,
  input: PatchLeadInput
): Partial<LeadBoardRow> {
  if (row.updated_by === MANUAL_EDITOR || input.texto_pronto !== undefined) return changes
  return { ...changes, texto_pronto: '' }
}

/**
 * Texto salvo pelo painel: igual ao padrão (novo ou antigo) vira '' — assim o lead segue o
 * padrão vigente (e o nome atual). Texto diferente é guardado como personalizado.
 */
export function normalizeSavedText(text: string): string {
  const t = text.replace(/\r\n/g, '\n')
  if (!t.trim()) return ''
  if (isLegacyDefaultText(t)) return ''
  return t.trim()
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

/**
 * Texto do importador: SEMPRE ignorado → '' (padrão Pandora dinâmico). Decisão do dono: só o texto
 * gravado à mão no painel é personalizado; o importador não define texto.
 */
export function normalizeImportedText(_raw: unknown): string {
  return ''
}

type ImportedRow = Partial<LeadBoardRow> & { phone: string; updated_by: string }

/**
 * Junta a linha importada com a existente. Regras:
 * - linha editada à mão no painel (updated_by = MANUAL_EDITOR) → nome/prioridade/pedido/texto
 *   ficam como estão (a edição manual vence; o importador só atualiza "ultima");
 * - texto: o do arquivo é ignorado; linha de importação (ou legada) fica com '' (padrão Pandora);
 *   linha manual mantém o texto manual (padrão salvo à mão vira '');
 * - campo vazio no arquivo nunca apaga valor existente;
 * - devolve null se nada mudou (não grava).
 * Sempre devolve as mesmas colunas (exigência do upsert em lote).
 */
export function mergeImportedRow(existing: LeadBoardRow, incoming: ImportedRow): ImportedRow | null {
  const manual = existing.updated_by === MANUAL_EDITOR
  const pick = (field: 'nome' | 'prioridade' | 'pedido') => {
    const value = (incoming[field] as string | undefined) ?? ''
    if (manual || !value) return existing[field]
    return value
  }
  // Texto: só o manual é preservado; o resto vira '' (padrão dinâmico com o primeiro nome atual).
  const texto = manual ? existing.texto_pronto : ''
  const textoFinal = isLegacyDefaultText(texto) ? '' : texto
  const merged: ImportedRow = {
    phone: existing.phone,
    nome: pick('nome'),
    prioridade: pick('prioridade'),
    pedido: pick('pedido'),
    texto_pronto: textoFinal,
    ultima: incoming.ultima || existing.ultima,
    updated_by: manual ? MANUAL_EDITOR : IMPORT_EDITOR,
  }
  const same = (['nome', 'prioridade', 'pedido', 'texto_pronto', 'ultima'] as const).every(
    (k) => (merged[k] ?? null) === (existing[k] ?? null)
  )
  return same ? null : merged
}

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
    rows.set(phone, {
      phone,
      nome: str(l.lead, 200),
      prioridade: str(l.prioridade, 20),
      pedido: str(l.pedido, 2000),
      // Contrato: o importador não define texto — o do arquivo é ignorado ('' = padrão Pandora
      // aplicado na leitura). Ver docs/painel-leads.md.
      texto_pronto: normalizeImportedText(l.texto),
      ultima: str(l.ultima, 500) || null,
      updated_by: IMPORT_EDITOR,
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
  const existingRows = new Map((await repo.getBoardRows(phones)).map((r) => [r.phone, r]))
  // Inserções e atualizações em chamadas SEPARADAS: o PostgREST monta as colunas pela união
  // das chaves do lote e preencheria com NULL as ausentes (quebraria NOT NULL ou, pior,
  // reverteria `oculto`). Atualização nunca envia origem/oculto/conversation_id.
  const toUpdate = phones
    .filter((p) => existingRows.has(p))
    .map((p) => mergeImportedRow(existingRows.get(p)!, rows.get(p)!))
  const changed = toUpdate.filter((r): r is NonNullable<typeof r> => r !== null)
  const toInsert = phones
    .filter((p) => !existingRows.has(p))
    .map((p) => {
      const r = rows.get(p)!
      return { ...r, prioridade: r.prioridade || '2', origem: 'importado' as const, oculto: false }
    })
  result.atualizados = toUpdate.length
  result.criados = toInsert.length
  if (toInsert.length) await repo.upsertBoardRows(toInsert)
  // Só grava o que mudou: não troca a versão (updated_at) à toa e não gera 409 em quem está editando.
  if (changed.length) {
    await repo.upsertBoardRows(changed)
    // Trilha: cada campo que a importação mudou, com autor 'importado'.
    const at = new Date().toISOString()
    // texto_pronto fica fora: o importador não define texto (só limpa o importado para '' — o texto
    // exibido continua o padrão Pandora), então não é uma alteração visível de ninguém.
    const trail = changed
      .flatMap((r) => diffLeadFields(r.phone, existingRows.get(r.phone)!, r, IMPORT_ACTOR, at))
      .filter((c) => c.campo !== 'texto_pronto')
    await recordChanges(repo, trail, 'import')
  }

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
