// @vitest-environment node
/**
 * Server Actions do dashboard (dados iniciais de inbox/dashboard/campanhas/forms)
 * liam com a chave publicável (role anon). Agora usam service role, mas só com
 * sessão admin válida — Server Actions podem ser chamadas por POST direto.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => ({
  mocks: { validateSession: vi.fn(), adminFrom: vi.fn(), anonUsed: vi.fn() },
}))

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))
vi.mock('@/lib/user-auth', () => ({ validateSession: mocks.validateSession }))
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({ from: mocks.adminFrom }) }))
vi.mock('@/lib/supabase-server', () => ({
  createClient: async () => {
    mocks.anonUsed()
    throw new Error('não deve usar a chave publicável')
  },
}))

import { getInboxInitialData } from '@/app/(dashboard)/inbox/actions'
import { getDashboardData } from '@/app/(dashboard)/actions/dashboard'
import { getCampaignsInitialData } from '@/app/(dashboard)/campaigns/actions'
import { getFormsInitialData } from '@/app/(dashboard)/forms/actions'

function chain(rowsByTable: Record<string, unknown[]>) {
  return (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'order', 'limit', 'range', 'not', 'gte', 'eq']) b[m] = () => b
    b.then = (res: (v: unknown) => void) => res({ data: rowsByTable[table] ?? [], count: (rowsByTable[table] ?? []).length, error: null })
    return b
  }
}

beforeEach(() => {
  mocks.validateSession.mockReset()
  mocks.adminFrom.mockReset()
  mocks.anonUsed.mockReset()
})

describe('sem sessão admin → dados vazios e nenhum acesso ao banco', () => {
  it.each([
    ['inbox', () => getInboxInitialData()],
    ['dashboard', () => getDashboardData()],
    ['campanhas', () => getCampaignsInitialData()],
    ['forms', () => getFormsInitialData()],
  ])('%s', async (_n, fn) => {
    mocks.validateSession.mockResolvedValue(false)
    const data = await fn()
    expect(data).toBeTruthy()
    expect(mocks.adminFrom).not.toHaveBeenCalled()
    expect(mocks.anonUsed).not.toHaveBeenCalled()
  })

  it('formatos vazios compatíveis com as páginas', async () => {
    mocks.validateSession.mockResolvedValue(false)
    expect(await getInboxInitialData()).toEqual({ conversations: [], labels: [], quickReplies: [], totalUnread: 0 })
    const dash = await getDashboardData()
    expect(dash.recentCampaigns).toEqual([])
    expect(dash.stats.chartData).toHaveLength(30)
    expect(await getCampaignsInitialData()).toMatchObject({ data: [], total: 0, offset: 0, folders: [], tags: [] })
    expect((await getFormsInitialData()).forms).toEqual([])
  })
})

describe('com sessão admin → service role (não a chave publicável)', () => {
  it('inbox: carrega conversas, labels e quick replies', async () => {
    mocks.validateSession.mockResolvedValue(true)
    mocks.adminFrom.mockImplementation(
      chain({
        inbox_conversations: [{ id: 'c1', unread_count: 2, labels: [{ label: { id: 'l1' } }] }],
        inbox_labels: [{ id: 'l1' }],
        inbox_quick_replies: [{ id: 'q1' }],
      })
    )
    const data = await getInboxInitialData()
    expect(data.conversations).toHaveLength(1)
    expect(data.conversations[0].labels).toEqual([{ id: 'l1' }])
    expect(data.totalUnread).toBe(2)
    expect(data.labels).toHaveLength(1)
    expect(data.quickReplies).toHaveLength(1)
    expect(mocks.anonUsed).not.toHaveBeenCalled()
  })

  it('dashboard, campanhas e forms usam o service role', async () => {
    mocks.validateSession.mockResolvedValue(true)
    mocks.adminFrom.mockImplementation(
      chain({ campaigns: [{ id: 'k1', name: 'K', status: 'Concluído', sent: 3 }], contacts: [{ tags: ['b', 'a'] }] })
    )
    expect((await getDashboardData()).recentCampaigns[0].id).toBe('k1')
    expect((await getCampaignsInitialData()).data[0].id).toBe('k1')
    expect((await getFormsInitialData()).tags).toEqual(['a', 'b'])
    expect(mocks.adminFrom).toHaveBeenCalledWith('campaigns')
    expect(mocks.adminFrom).toHaveBeenCalledWith('contacts')
    expect(mocks.anonUsed).not.toHaveBeenCalled()
  })
})
