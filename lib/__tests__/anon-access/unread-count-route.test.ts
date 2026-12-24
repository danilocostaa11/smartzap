// @vitest-environment node
/**
 * GET /api/inbox/unread-count — substitui a leitura anônima que o navegador fazia
 * em inbox_conversations. Só admin; token de atendente → 403; sem auth → 401.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => ({
  mocks: { validateSession: vi.fn(), adminFrom: vi.fn(), calls: [] as unknown[][] },
}))

vi.mock('@/lib/user-auth', () => ({ validateSession: mocks.validateSession }))
vi.mock('@/lib/supabase', async () => {
  const { createTokenDb } = await import('@/tests/helpers/attendant-token-fixtures')
  const tokenDb = createTokenDb()
  const db = { from: (t: string) => (t === 'attendant_tokens' ? tokenDb.from(t) : mocks.adminFrom(t)) }
  return { getSupabaseAdmin: () => db, supabase: db }
})

import { GET } from '@/app/api/inbox/unread-count/route'
import { T, makeRequest } from '@/tests/helpers/attendant-token-fixtures'

const url = '/api/inbox/unread-count'

beforeEach(() => {
  mocks.validateSession.mockReset().mockResolvedValue(false)
  mocks.calls.length = 0
  mocks.adminFrom.mockReset().mockImplementation((table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'gt', 'eq']) {
      b[m] = (...args: unknown[]) => {
        mocks.calls.push([table, m, ...args])
        return b
      }
    }
    b.then = (res: (v: unknown) => void) => res({ count: 4, error: null })
    return b
  })
})

describe('GET /api/inbox/unread-count', () => {
  it('sem sessão → 401 e não consulta o banco', async () => {
    const res = await GET(makeRequest(url, { method: 'GET' }))
    expect(res.status).toBe(401)
    expect(mocks.adminFrom).not.toHaveBeenCalled()
  })

  it('token de atendente (mesmo completo) → 403', async () => {
    for (const token of [T.full, T.leadsOnly]) {
      const res = await GET(makeRequest(url, { method: 'GET', token }))
      expect(res.status).toBe(403)
    }
    expect(mocks.adminFrom).not.toHaveBeenCalled()
  })

  it('admin → conta conversas abertas com não lidas (mesmo filtro do hook antigo)', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await GET(makeRequest(url, { method: 'GET' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ count: 4 })
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(mocks.calls).toEqual([
      ['inbox_conversations', 'select', 'id', { count: 'exact', head: true }],
      ['inbox_conversations', 'gt', 'unread_count', 0],
      ['inbox_conversations', 'eq', 'status', 'open'],
    ])
  })

  it('erro do banco → 500 sem vazar detalhes', async () => {
    mocks.validateSession.mockResolvedValue(true)
    mocks.adminFrom.mockImplementation(() => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'gt', 'eq']) b[m] = () => b
      b.then = (res: (v: unknown) => void) => res({ count: null, error: { message: 'boom' } })
      return b
    })
    const res = await GET(makeRequest(url, { method: 'GET' }))
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('boom')
  })
})
