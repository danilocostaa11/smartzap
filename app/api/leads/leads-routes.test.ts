// @vitest-environment node
/**
 * Rotas /api/leads/* — autenticação (token de atendente OU sessão admin),
 * permissões (atendente não edita/importa), validação e autor do evento.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => ({
  mocks: {
    validateSession: vi.fn(),
    repo: { current: null as unknown },
  },
}))

vi.mock('@/lib/user-auth', () => ({ validateSession: mocks.validateSession }))
vi.mock('@/lib/supabase', async () => {
  const { createTokenDb } = await import('@/tests/helpers/attendant-token-fixtures')
  return { getSupabaseAdmin: () => createTokenDb(), supabase: createTokenDb() }
})
vi.mock('@/lib/leads/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/leads/repo')>()
  return { ...actual, getLeadRepo: () => mocks.repo.current }
})

import { T, makeRequest } from '@/tests/helpers/attendant-token-fixtures'
import { createInMemoryLeadRepo, type InMemoryLeadRepo } from '@/tests/helpers/in-memory-lead-repo'
import type { LeadBoardRow } from '@/lib/leads/repo'
import { GET as getBoard } from './board/route'
import { PATCH as patchBoard } from './board/[phone]/route'
import { POST as postEvent } from './events/route'
import { POST as postImport } from './import/route'

const LEAD_A = '5561999990001'
const LEAD_HIDDEN = '5561999990002'
const INBOX_PHONE = '5561999990003'
const OWNER = '5561988880000'

const row = (phone: string, extra: Partial<LeadBoardRow> = {}): LeadBoardRow => ({
  phone,
  nome: `Lead ${phone.slice(-4)}`,
  prioridade: '1',
  pedido: 'Quer 2 quartos',
  texto_pronto: 'Olá! Aqui é ______.',
  ultima: null,
  oculto: false,
  conversation_id: null,
  origem: 'importado',
  ...extra,
})

const recent = () => new Date(Date.now() - 3600_000).toISOString()

let repo: InMemoryLeadRepo
const params = (phone: string) => ({ params: Promise.resolve({ phone }) })

beforeEach(() => {
  mocks.validateSession.mockReset()
  mocks.validateSession.mockResolvedValue(false)
  repo = createInMemoryLeadRepo({
    rows: [row(LEAD_A), row(LEAD_HIDDEN, { oculto: true })],
    conversations: [
      { id: 'c-inbox', phone: `+${INBOX_PHONE}`, handoff_summary: 'Pediu corretor', last_message_preview: 'Oi', last_message_at: recent(), contact_name: 'Maria Teste' },
      { id: 'c-owner', phone: `+${OWNER}`, handoff_summary: null, last_message_preview: 'teste', last_message_at: recent(), contact_name: 'Dono' },
    ],
  })
  mocks.repo.current = repo
  vi.stubEnv('HANDOFF_ALERT_ENABLED', 'true')
  vi.stubEnv('HANDOFF_ALERT_WHATSAPP_TO', OWNER)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('autenticação das rotas /api/leads/*', () => {
  it('sem token e sem sessão → 401 genérico em todas as rotas, sem dados', async () => {
    const responses = [
      await getBoard(makeRequest('/api/leads/board')),
      await postEvent(makeRequest('/api/leads/events', { method: 'POST', body: { lead_phone: LEAD_A, status: 'Atendido' } })),
      await patchBoard(makeRequest(`/api/leads/board/${LEAD_A}`, { method: 'PATCH', body: { pedido: 'x' } }), params(LEAD_A)),
      await postImport(makeRequest('/api/leads/import', { method: 'POST', body: { leads: [] } })),
    ]
    for (const res of responses) {
      expect(res.status).toBe(401)
      expect(res.headers.get('cache-control')).toContain('no-store')
      expect(await res.json()).toEqual({ error: 'Não autorizado' })
    }
    expect(repo.state.events).toHaveLength(0)
  })

  it.each([
    ['inativo', T.inactive],
    ['expirado', T.expired],
    ['desconhecido', T.unknown],
    ['vazio', ''],
    ['formato inválido', 'abc'],
  ])('token %s → 401 (mesmo com sessão admin no aparelho)', async (_label, token) => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await getBoard(makeRequest('/api/leads/board', { token }))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Não autorizado' })
  })

  it('API key não substitui token/sessão no painel de leads', async () => {
    vi.stubEnv('SMARTZAP_API_KEY', 'chave-ficticia-de-teste')
    const res = await getBoard(makeRequest('/api/leads/board', { headers: { 'x-api-key': 'chave-ficticia-de-teste' } }))
    expect(res.status).toBe(401)
  })

  it('token sem canView → 403', async () => {
    const res = await getBoard(makeRequest('/api/leads/board', { token: T.noView }))
    expect(res.status).toBe(403)
  })
})

describe('GET /api/leads/board', () => {
  it('atendente leadsOnly vê lista sem ocultos e sem o dono, com nome do token', async () => {
    const res = await getBoard(makeRequest('/api/leads/board', { token: T.leadsOnly }))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toContain('no-store')
    const body = await res.json()
    expect(body.viewer).toEqual({ kind: 'atendente', name: 'Corretora Teste', canEdit: false })
    const phones = body.leads.map((l: { phone: string }) => l.phone)
    expect(phones).toContain(LEAD_A)
    expect(phones).toContain(INBOX_PHONE)
    expect(phones).not.toContain(LEAD_HIDDEN)
    expect(phones).not.toContain(OWNER)
  })

  it('admin (sessão) vê ocultos e pode editar', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await getBoard(makeRequest('/api/leads/board'))
    const body = await res.json()
    expect(body.viewer.kind).toBe('admin')
    expect(body.viewer.canEdit).toBe(true)
    expect(body.leads.map((l: { phone: string }) => l.phone)).toContain(LEAD_HIDDEN)
  })
})

describe('POST /api/leads/events', () => {
  it('status inválido → 400', async () => {
    const res = await postEvent(
      makeRequest('/api/leads/events', { method: 'POST', token: T.leadsOnly, body: { lead_phone: LEAD_A, status: 'Atendido – quente' } })
    )
    expect(res.status).toBe(400)
    expect(repo.state.events).toHaveLength(0)
  })

  it('observação longa demais e data no futuro → 400', async () => {
    const long = await postEvent(
      makeRequest('/api/leads/events', { method: 'POST', token: T.leadsOnly, body: { lead_phone: LEAD_A, status: 'Atendido', note: 'x'.repeat(1001) } })
    )
    expect(long.status).toBe(400)
    const future = await postEvent(
      makeRequest('/api/leads/events', {
        method: 'POST',
        token: T.leadsOnly,
        body: { lead_phone: LEAD_A, status: 'Atendido', occurred_at: new Date(Date.now() + 3 * 86400_000).toISOString() },
      })
    )
    expect(future.status).toBe(400)
  })

  it('nome do evento vem do token — campos de autor no corpo são ignorados', async () => {
    const res = await postEvent(
      makeRequest('/api/leads/events', {
        method: 'POST',
        token: T.leadsOnly,
        body: { lead_phone: LEAD_A, status: 'Atendido', note: 'Visita sábado', actor_name: 'Outra Pessoa', actor_type: 'admin' },
      })
    )
    expect(res.status).toBe(201)
    expect(repo.state.events).toHaveLength(1)
    expect(repo.state.events[0]).toMatchObject({
      lead_phone: LEAD_A,
      actor_name: 'Corretora Teste',
      actor_type: 'atendente',
      attendant_token_id: '00000000-0000-4000-8000-000000000001',
      status: 'Atendido',
      note: 'Visita sábado',
    })
  })

  it('admin grava como "admin"; telefone é normalizado', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await postEvent(
      makeRequest('/api/leads/events', { method: 'POST', body: { lead_phone: '+55 (61) 99999-0001', status: 'Visitou' } })
    )
    expect(res.status).toBe(201)
    expect(repo.state.events[0]).toMatchObject({ lead_phone: LEAD_A, actor_name: 'admin', actor_type: 'admin', attendant_token_id: null })
  })

  it('lead do inbox (sem linha no board) aceita evento', async () => {
    const res = await postEvent(makeRequest('/api/leads/events', { method: 'POST', token: T.leadsOnly, body: { lead_phone: INBOX_PHONE, status: 'Chamado, sem resposta' } }))
    expect(res.status).toBe(201)
  })

  it('atendente não registra em lead oculto, desconhecido ou no número do dono (404)', async () => {
    for (const phone of [LEAD_HIDDEN, '5561900000000', OWNER]) {
      const res = await postEvent(makeRequest('/api/leads/events', { method: 'POST', token: T.leadsOnly, body: { lead_phone: phone, status: 'Atendido' } }))
      expect(res.status).toBe(404)
    }
    expect(repo.state.events).toHaveLength(0)
  })
})

describe('PATCH /api/leads/board/[phone] e POST /api/leads/import — só admin', () => {
  it.each([T.leadsOnly, T.full])('atendente (%s) recebe 403 e nada muda', async (token) => {
    const patch = await patchBoard(
      makeRequest(`/api/leads/board/${LEAD_A}`, { method: 'PATCH', token, body: { prioridade: '0', oculto: true } }),
      params(LEAD_A)
    )
    expect(patch.status).toBe(403)
    const imp = await postImport(makeRequest('/api/leads/import', { method: 'POST', token, body: { leads: [{ telefone: '5561999990009', lead: 'X' }] } }))
    expect(imp.status).toBe(403)
    expect(repo.state.rows.get(LEAD_A)?.prioridade).toBe('1')
    expect(repo.state.rows.get(LEAD_A)?.oculto).toBe(false)
    expect(repo.state.rows.has('5561999990009')).toBe(false)
  })

  it('token leadsOnly + cookie de admin no mesmo aparelho continua 403 (vale o token)', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await patchBoard(makeRequest(`/api/leads/board/${LEAD_A}`, { method: 'PATCH', token: T.leadsOnly, body: { pedido: 'x' } }), params(LEAD_A))
    expect(res.status).toBe(403)
  })

  it('admin edita prioridade/pedido/texto/oculto', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await patchBoard(
      makeRequest(`/api/leads/board/${LEAD_A}`, { method: 'PATCH', body: { prioridade: '0', pedido: 'Novo', texto_pronto: 'Oi ______', oculto: true } }),
      params(LEAD_A)
    )
    expect(res.status).toBe(200)
    expect(repo.state.rows.get(LEAD_A)).toMatchObject({ prioridade: '0', pedido: 'Novo', texto_pronto: 'Oi ______', oculto: true, updated_by: 'admin' })
  })

  it('admin editando lead do inbox cria a linha (origem inbox, conversation_id)', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await patchBoard(makeRequest(`/api/leads/board/${INBOX_PHONE}`, { method: 'PATCH', body: { prioridade: '1' } }), params(INBOX_PHONE))
    expect(res.status).toBe(200)
    expect(repo.state.rows.get(INBOX_PHONE)).toMatchObject({ origem: 'inbox', conversation_id: 'c-inbox', prioridade: '1', pedido: 'Pediu corretor', nome: 'Maria Teste' })
  })

  it('PATCH: campo desconhecido/inválido → 400; lead inexistente → 404', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const bad = await patchBoard(makeRequest(`/api/leads/board/${LEAD_A}`, { method: 'PATCH', body: { origem: 'inbox' } }), params(LEAD_A))
    expect(bad.status).toBe(400)
    const empty = await patchBoard(makeRequest(`/api/leads/board/${LEAD_A}`, { method: 'PATCH', body: {} }), params(LEAD_A))
    expect(empty.status).toBe(400)
    const missing = await patchBoard(makeRequest('/api/leads/board/5561900000000', { method: 'PATCH', body: { pedido: 'x' } }), params('5561900000000'))
    expect(missing.status).toBe(404)
  })

  it('admin importa; JSON inválido → 400', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const bad = await postImport(makeRequest('/api/leads/import', { method: 'POST', rawBody: '{nao é json' }))
    expect(bad.status).toBe(400)
    const noLeads = await postImport(makeRequest('/api/leads/import', { method: 'POST', body: { titulo: 'x' } }))
    expect(noLeads.status).toBe(400)
    const ok = await postImport(
      makeRequest('/api/leads/import', { method: 'POST', body: { titulo: 'Painel', leads: [{ telefone: '61 99999-0009', lead: 'Novo Lead', prioridade: '2' }] } })
    )
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ criados: 1, atualizados: 0, eventos_novos: 0 })
    expect(repo.state.rows.has('5561999990009')).toBe(true)
  })
})
