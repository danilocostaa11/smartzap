/**
 * Nova forma de atualização (polling pelas APIs autenticadas) que substitui o
 * realtime anônimo — ver lib/live-refresh.ts.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  buildCampaignSnapshot,
  detectCampaignTransitions,
  fetchUnreadCount,
  getCampaignDetailRefreshMs,
  LIVE_REFRESH_MS,
} from '@/lib/live-refresh'
import { CampaignStatus } from '@/types'

describe('LIVE_REFRESH_MS', () => {
  it('inbox admin atualiza pelo menos tão rápido quanto o /atendimento (10s lista, 3s mensagens)', () => {
    expect(LIVE_REFRESH_MS.inboxList).toBeLessThanOrEqual(10_000)
    expect(LIVE_REFRESH_MS.inboxMessages).toBeLessThanOrEqual(3_000)
    expect(LIVE_REFRESH_MS.inboxConversation).toBeLessThanOrEqual(5_000)
    expect(LIVE_REFRESH_MS.unreadCount).toBeLessThanOrEqual(15_000)
  })

  it('nenhum intervalo agressivo demais (< 2s) para não sobrecarregar a API', () => {
    for (const ms of Object.values(LIVE_REFRESH_MS)) expect(ms).toBeGreaterThanOrEqual(2_000)
  })
})

describe('getCampaignDetailRefreshMs', () => {
  it('enviando/agendada → polling curto', () => {
    expect(getCampaignDetailRefreshMs(CampaignStatus.SENDING)).toBe(LIVE_REFRESH_MS.campaignDetail)
    expect(getCampaignDetailRefreshMs(CampaignStatus.SCHEDULED)).toBe(LIVE_REFRESH_MS.campaignDetail)
  })
  it('concluída → polling mais espaçado', () => {
    expect(getCampaignDetailRefreshMs(CampaignStatus.COMPLETED)).toBe(LIVE_REFRESH_MS.campaignDetail * 3)
  })
  it('rascunho/pausada/falhou/cancelada/sem status → sem polling', () => {
    for (const s of [CampaignStatus.DRAFT, CampaignStatus.PAUSED, CampaignStatus.FAILED, CampaignStatus.CANCELLED, undefined, null]) {
      expect(getCampaignDetailRefreshMs(s)).toBe(false)
    }
  })
})

describe('detectCampaignTransitions (toast de campanha concluída/falhou)', () => {
  const now = Date.parse('2026-12-10T12:00:00Z')
  const c = (id: string, status: string, completedAt: string | null = null) => ({ id, name: `Camp ${id}`, status, completedAt }) as never

  it('primeiro snapshot não gera evento (não notifica campanhas antigas)', () => {
    expect(detectCampaignTransitions(null, [c('a', 'Concluído', '2026-12-10T11:59:00Z')], now)).toEqual([])
  })

  it('gera UPDATE no formato do payload realtime quando o status muda', () => {
    const prev = buildCampaignSnapshot([c('a', 'Enviando'), c('b', 'Enviando')])
    const out = detectCampaignTransitions(prev, [c('a', 'Concluído', '2026-12-10T12:00:05Z'), c('b', 'Enviando')], now)
    expect(out).toEqual([
      {
        eventType: 'UPDATE',
        new: { id: 'a', name: 'Camp a', status: 'Concluído', completed_at: '2026-12-10T12:00:05Z' },
        old: { id: 'a', status: 'Enviando', completed_at: null },
      },
    ])
  })

  it('status igual → nada (contadores mudando não viram toast)', () => {
    const prev = buildCampaignSnapshot([c('a', 'Concluído', '2026-12-10T10:00:00Z')])
    expect(detectCampaignTransitions(prev, [c('a', 'Concluído', '2026-12-10T10:00:00Z')], now)).toEqual([])
  })

  it('campanha nova que já terminou depois do último poll → notifica; antiga → não', () => {
    const prev = buildCampaignSnapshot([])
    const out = detectCampaignTransitions(
      prev,
      [c('nova', 'Falhou', '2026-12-10T12:00:03Z'), c('velha', 'Concluído', '2026-12-01T00:00:00Z'), c('rasc', 'Rascunho')],
      now
    )
    expect(out.map((u) => u.new.id)).toEqual(['nova'])
    expect(out[0].old.status).toBeNull()
  })

  it('ignora itens sem id', () => {
    const prev = buildCampaignSnapshot([c('a', 'Enviando')])
    expect(detectCampaignTransitions(prev, [{ name: 'x', status: 'Concluído' } as never], now)).toEqual([])
  })
})

describe('fetchUnreadCount (badge de não lidas pela API autenticada)', () => {
  const resp = (status: number, body: unknown) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response

  it('chama /api/inbox/unread-count (não a REST do Supabase) e devolve o count', async () => {
    const f = vi.fn(async () => resp(200, { count: 7 }))
    await expect(fetchUnreadCount(f as unknown as typeof fetch)).resolves.toBe(7)
    expect(f).toHaveBeenCalledWith('/api/inbox/unread-count', { cache: 'no-store' })
  })

  it('401/500/erro de rede/corpo inválido → 0 (badge some, tela não quebra)', async () => {
    for (const f of [
      async () => resp(401, { error: 'x' }),
      async () => resp(500, {}),
      async () => resp(200, { count: 'abc' }),
      async () => resp(200, { count: -3 }),
      async () => {
        throw new Error('offline')
      },
    ]) {
      await expect(fetchUnreadCount(f as unknown as typeof fetch)).resolves.toBe(0)
    }
  })
})
