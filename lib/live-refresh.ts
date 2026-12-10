/**
 * Atualização "ao vivo" sem depender de leitura anônima do banco.
 *
 * Contexto: o realtime `postgres_changes` do Supabase respeita RLS. O navegador
 * conecta com a chave publicável (role `anon`), então só recebia eventos porque
 * as tabelas tinham policies `USING (true)` para anon — o que também deixava
 * qualquer pessoa com a chave ler conversas, contatos etc. pela REST.
 *
 * Com essas policies removidas, o socket continua conectando mas não entrega
 * mais eventos dessas tabelas. Para manter a tela atualizada, as queries que
 * dependiam desses eventos passam a fazer polling curto pelas APIs autenticadas
 * (cookie de sessão / token de atendente). O React Query só dispara o intervalo
 * com a aba visível (`refetchIntervalInBackground` = false por padrão).
 *
 * As assinaturas realtime existentes foram mantidas: enquanto o banco antigo
 * (com as policies abertas) estiver no ar, elas continuam dando atualização
 * instantânea; depois da migração, o polling assume sozinho.
 */

import { CampaignStatus, type Campaign } from '@/types'

/** Intervalos de polling (ms) das telas que antes dependiam do realtime anônimo. */
export const LIVE_REFRESH_MS = {
  /** Lista de conversas do inbox admin (o /atendimento usa 10s). */
  inboxList: 5_000,
  /** Cabeçalho/estado da conversa aberta no inbox admin. */
  inboxConversation: 5_000,
  /** Mensagens da conversa aberta (mesmo valor do /atendimento). */
  inboxMessages: 3_000,
  /** Badge de não lidas na barra lateral. */
  unreadCount: 10_000,
  /** Lista de campanhas. */
  campaignsList: 15_000,
  /** Detalhe de campanha ativa (status/contadores vindos do webhook). */
  campaignDetail: 10_000,
  /** Observador de campanhas para o toast "concluída/falhou". */
  campaignNotifications: 15_000,
  /** Banner de alertas da conta. */
  accountAlerts: 30_000,
  /** Contatos (lista/estatísticas), templates e flows. */
  backgroundLists: 30_000,
} as const

/**
 * Intervalo de polling do detalhe da campanha (fora do warmup de rascunho).
 * Enviando/agendada: curto. Concluída: mais espaçado (entregues/lidas ainda
 * mudam pelo webhook). Demais estados: sem polling.
 */
export function getCampaignDetailRefreshMs(status: string | null | undefined): number | false {
  if (status === CampaignStatus.SENDING || status === CampaignStatus.SCHEDULED) {
    return LIVE_REFRESH_MS.campaignDetail
  }
  if (status === CampaignStatus.COMPLETED) return LIVE_REFRESH_MS.campaignDetail * 3
  return false
}

// =============================================================================
// Toast de campanha concluída/falhou via polling
// =============================================================================

export interface CampaignStatusSnapshotEntry {
  status: string
  completedAt: string | null
}

export type CampaignStatusSnapshot = Map<string, CampaignStatusSnapshotEntry>

/** Formato compatível com o payload de `postgres_changes` usado pelos toasts. */
export interface SyntheticCampaignUpdate {
  eventType: 'UPDATE'
  new: { id: string; name: string; status: string; completed_at: string | null }
  old: { id: string; status: string | null; completed_at: string | null }
}

const FINAL_STATUSES = new Set(['Concluído', 'Falhou'])

export function buildCampaignSnapshot(
  campaigns: Pick<Campaign, 'id' | 'status' | 'completedAt'>[]
): CampaignStatusSnapshot {
  const snap: CampaignStatusSnapshot = new Map()
  for (const c of campaigns) {
    if (!c?.id) continue
    snap.set(c.id, { status: String(c.status ?? ''), completedAt: c.completedAt ?? null })
  }
  return snap
}

/**
 * Compara a lista atual de campanhas com a anterior e gera "updates" sintéticos
 * para transições de status. O primeiro snapshot (prev = null) não gera nada,
 * para não disparar toast de campanhas que já tinham terminado antes.
 *
 * Campanhas que aparecem pela primeira vez já em estado final só geram evento
 * se terminaram depois de `sinceMs` (ex.: campanha pequena criada e concluída
 * entre duas consultas).
 */
export function detectCampaignTransitions(
  prev: CampaignStatusSnapshot | null,
  campaigns: Pick<Campaign, 'id' | 'name' | 'status' | 'completedAt'>[],
  sinceMs: number
): SyntheticCampaignUpdate[] {
  if (!prev) return []
  const out: SyntheticCampaignUpdate[] = []
  for (const c of campaigns) {
    if (!c?.id) continue
    const status = String(c.status ?? '')
    const completedAt = c.completedAt ?? null
    const before = prev.get(c.id)

    if (before) {
      if (before.status === status) continue
    } else {
      if (!FINAL_STATUSES.has(status)) continue
      const doneAt = completedAt ? Date.parse(completedAt) : NaN
      if (!Number.isFinite(doneAt) || doneAt < sinceMs) continue
    }

    out.push({
      eventType: 'UPDATE',
      new: { id: c.id, name: c.name, status, completed_at: completedAt },
      old: { id: c.id, status: before?.status ?? null, completed_at: before?.completedAt ?? null },
    })
  }
  return out
}

// =============================================================================
// Badge de não lidas
// =============================================================================

/** Lê `{ count }` da rota /api/inbox/unread-count; qualquer falha vira 0. */
export async function fetchUnreadCount(fetchImpl: typeof fetch = fetch): Promise<number> {
  try {
    const res = await fetchImpl('/api/inbox/unread-count', { cache: 'no-store' })
    if (!res.ok) return 0
    const body = (await res.json()) as { count?: unknown }
    const n = Number(body?.count)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  } catch {
    return 0
  }
}
