// @vitest-environment node
/**
 * Permissões no SERVIDOR das rotas de conversa usadas por /atendimento.
 * - token leadsOnly → 403 em leitura/envio/assumir/devolver/handoff
 * - token sem canReply → nunca envia mensagem nem assume
 * - token inativo/expirado → 401; sem auth → 401
 * - rotas só-admin (editar/excluir/pausar/retomar/listar) → 403 para qualquer token
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => ({
  mocks: {
    validateSession: vi.fn(),
    sendMessage: vi.fn(),
    listMessages: vi.fn(),
    getConversation: vi.fn(),
    patchConversation: vi.fn(),
    deleteConversation: vi.fn(),
    markAsRead: vi.fn(),
    listConversations: vi.fn(),
    serverUpdate: vi.fn(),
    adminFrom: vi.fn(),
  },
}))

vi.mock('@/lib/user-auth', () => ({ validateSession: mocks.validateSession }))
vi.mock('@/lib/supabase', async () => {
  const { createTokenDb } = await import('@/tests/helpers/attendant-token-fixtures')
  const tokenDb = createTokenDb()
  const db = { from: (t: string) => (t === 'attendant_tokens' ? tokenDb.from(t) : mocks.adminFrom(t)) }
  return { getSupabaseAdmin: () => db, supabase: db }
})
vi.mock('@/lib/inbox/inbox-service', () => ({
  sendMessage: mocks.sendMessage,
  listMessages: mocks.listMessages,
  getConversation: mocks.getConversation,
  patchConversation: mocks.patchConversation,
  deleteConversation: mocks.deleteConversation,
  markAsRead: mocks.markAsRead,
  listConversations: mocks.listConversations,
}))
vi.mock('@/lib/ai/agents/chat-agent', () => ({ cancelDebounce: vi.fn() }))
// Rotas de takeover/pause/resume/return-to-bot/handoff usam o service role
// (lib/supabase-server-admin.ts → getSupabaseAdmin) depois de validar o chamador;
// não usam mais o client com a chave publicável (role anon).
vi.mock('@/lib/supabase-server', () => ({
  createClient: async () => {
    throw new Error('rotas de conversa não devem usar a chave publicável (anon)')
  },
}))

import { NextRequest } from 'next/server'
import { T, makeRequest } from '@/tests/helpers/attendant-token-fixtures'
import { GET as attendantList } from '@/app/api/attendant/conversations/route'
import { GET as convList } from '@/app/api/inbox/conversations/route'
import { DELETE as convDelete, GET as convGet, PATCH as convPatch } from '@/app/api/inbox/conversations/[id]/route'
import { GET as msgGet, POST as msgPost } from '@/app/api/inbox/conversations/[id]/messages/route'
import { POST as takeover } from '@/app/api/inbox/conversations/[id]/takeover/route'
import { POST as returnToBot } from '@/app/api/inbox/conversations/[id]/return-to-bot/route'
import { DELETE as handoffDelete, POST as handoffPost } from '@/app/api/inbox/conversations/[id]/handoff/route'
import { POST as markRead } from '@/app/api/inbox/conversations/[id]/read/route'
import { POST as pause } from '@/app/api/inbox/conversations/[id]/pause/route'
import { POST as resume } from '@/app/api/inbox/conversations/[id]/resume/route'
import { GET as tokensList, POST as tokensCreate } from '@/app/api/attendants/route'
import { DELETE as tokenDelete, PATCH as tokenPatch } from '@/app/api/attendants/[id]/route'

const ID = '11111111-1111-4111-8111-111111111111'
const ctx = { params: Promise.resolve({ id: ID }) }
type Handler = (req: NextRequest, c: typeof ctx) => Promise<Response>
const base = `/api/inbox/conversations/${ID}`

/** Rotas de conversa + permissão exigida */
const CONVERSATION_ROUTES: Array<[string, Handler, string, string, unknown?]> = [
  ['GET lista do atendimento', (r) => attendantList(r), '/api/attendant/conversations', 'GET'],
  ['GET conversa', convGet as Handler, base, 'GET'],
  ['GET mensagens', msgGet as Handler, `${base}/messages`, 'GET'],
  ['POST mensagem (envio)', msgPost as Handler, `${base}/messages`, 'POST', { content: 'Olá' }],
  ['POST takeover', takeover as Handler, `${base}/takeover`, 'POST'],
  ['POST return-to-bot', returnToBot as Handler, `${base}/return-to-bot`, 'POST'],
  ['POST handoff', handoffPost as Handler, `${base}/handoff`, 'POST', { reason: 'x' }],
  ['DELETE handoff', handoffDelete as Handler, `${base}/handoff`, 'DELETE'],
  ['POST read', markRead as Handler, `${base}/read`, 'POST'],
]

const ADMIN_ONLY_ROUTES: Array<[string, Handler, string, string, unknown?]> = [
  ['GET lista do inbox', (r) => convList(r), '/api/inbox/conversations', 'GET'],
  ['PATCH conversa', convPatch as Handler, base, 'PATCH', { mode: 'human' }],
  ['DELETE conversa', convDelete as Handler, base, 'DELETE'],
  ['POST pause', pause as Handler, `${base}/pause`, 'POST', { duration_minutes: 10 }],
  ['POST resume', resume as Handler, `${base}/resume`, 'POST'],
  ['GET tokens de atendente', (r) => tokensList(r), '/api/attendants', 'GET'],
  ['POST token de atendente', (r) => tokensCreate(r), '/api/attendants', 'POST', { name: 'X' }],
  ['PATCH token de atendente', tokenPatch as Handler, `/api/attendants/${ID}`, 'PATCH', { permissions: { canReply: true } }],
  ['DELETE token de atendente', tokenDelete as Handler, `/api/attendants/${ID}`, 'DELETE'],
]

const call = (h: Handler, url: string, method: string, body?: unknown, token?: string) =>
  h(makeRequest(url, { method, body, token }), ctx)

function assertNoSideEffects() {
  expect(mocks.sendMessage).not.toHaveBeenCalled()
  expect(mocks.serverUpdate).not.toHaveBeenCalled()
  expect(mocks.patchConversation).not.toHaveBeenCalled()
  expect(mocks.deleteConversation).not.toHaveBeenCalled()
  expect(mocks.listMessages).not.toHaveBeenCalled()
  expect(mocks.getConversation).not.toHaveBeenCalled()
  expect(mocks.adminFrom).not.toHaveBeenCalled()
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset()
  mocks.validateSession.mockResolvedValue(false)
  mocks.sendMessage.mockResolvedValue({ id: 'msg-1' })
  mocks.listMessages.mockResolvedValue({ messages: [], hasMore: false })
  mocks.getConversation.mockResolvedValue({ id: ID })
  mocks.markAsRead.mockResolvedValue(undefined)
  mocks.adminFrom.mockImplementation(() => {
    // Builder encadeável que registra qualquer escrita
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'order', 'limit', 'eq', 'or', 'update', 'insert']) {
      b[m] = (...args: unknown[]) => {
        if (m === 'update' || m === 'insert') mocks.serverUpdate(m, args)
        return b
      }
    }
    for (const m of ['single', 'maybeSingle']) {
      b[m] = () => Promise.resolve({ data: { id: 'conv-1', mode: 'human' }, error: null })
    }
    b.then = (res: (v: unknown) => void) => res({ data: [], error: null })
    return b
  })
})

describe('sem autenticação → 401', () => {
  it.each([...CONVERSATION_ROUTES, ...ADMIN_ONLY_ROUTES])('%s', async (_n, h, url, method, body) => {
    const res = await call(h, url, method, body)
    expect(res.status).toBe(401)
    assertNoSideEffects()
  })
})

describe('token inativo/expirado/desconhecido → 401', () => {
  it.each(CONVERSATION_ROUTES)('%s', async (_n, h, url, method, body) => {
    for (const token of [T.inactive, T.expired, T.unknown]) {
      const res = await call(h, url, method, body, token)
      expect(res.status).toBe(401)
    }
    assertNoSideEffects()
  })
})

describe('token leadsOnly → 403 em todas as rotas de conversa', () => {
  it.each(CONVERSATION_ROUTES)('%s', async (_n, h, url, method, body) => {
    const res = await call(h, url, method, body, T.leadsOnly)
    expect(res.status).toBe(403)
    assertNoSideEffects()
  })

  it('mesmo com cookie de admin válido no aparelho (vale o token)', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await call(msgPost as Handler, `${base}/messages`, 'POST', { content: 'Olá' }, T.leadsOnly)
    expect(res.status).toBe(403)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })
})

describe('token sem canReply não envia mensagem por nenhuma rota', () => {
  it.each([
    ['POST mensagem', msgPost as Handler, `${base}/messages`, 'POST', { content: 'Olá' }],
    ['POST takeover', takeover as Handler, `${base}/takeover`, 'POST', undefined],
  ] as const)('%s → 403', async (_n, h, url, method, body) => {
    const res = await call(h, url, method, body, T.viewOnly)
    expect(res.status).toBe(403)
    assertNoSideEffects()
  })

  it('sem canHandoff não devolve para IA nem faz handoff', async () => {
    for (const [h, url, method, body] of [
      [returnToBot, `${base}/return-to-bot`, 'POST', undefined],
      [handoffPost, `${base}/handoff`, 'POST', { reason: 'x' }],
      [handoffDelete, `${base}/handoff`, 'DELETE', undefined],
    ] as const) {
      const res = await call(h as Handler, url, method, body, T.viewOnly)
      expect(res.status).toBe(403)
    }
    assertNoSideEffects()
  })

  it('mas pode ler (canView)', async () => {
    const res = await call(msgGet as Handler, `${base}/messages`, 'GET', undefined, T.viewOnly)
    expect(res.status).toBe(200)
  })
})

describe('rotas só-admin recusam qualquer token de atendente (403)', () => {
  it.each(ADMIN_ONLY_ROUTES)('%s', async (_n, h, url, method, body) => {
    const res = await call(h, url, method, body, T.full)
    expect(res.status).toBe(403)
    assertNoSideEffects()
  })
})

describe('caminhos permitidos', () => {
  it('token com canReply envia mensagem', async () => {
    const res = await call(msgPost as Handler, `${base}/messages`, 'POST', { content: 'Olá' }, T.full)
    expect(res.status).toBe(201)
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('admin com sessão envia mensagem', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await call(msgPost as Handler, `${base}/messages`, 'POST', { content: 'Olá' })
    expect(res.status).toBe(201)
  })

  it('API key (MCP) continua aceita para takeover', async () => {
    vi.stubEnv('SMARTZAP_API_KEY', 'chave-ficticia-de-teste')
    const res = await takeover(
      makeRequest(`${base}/takeover`, { method: 'POST', headers: { 'x-api-key': 'chave-ficticia-de-teste' } }),
      ctx
    )
    expect(res.status).toBe(200)
    vi.unstubAllEnvs()
  })

  it('Authorization não-Bearer (ex.: Basic de proxy) não derruba a sessão válida', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await msgPost(
      makeRequest(`${base}/messages`, { method: 'POST', body: { content: 'Olá' }, headers: { authorization: 'Basic dXNlcjpwYXNz' } }),
      ctx
    )
    expect(res.status).toBe(201)
  })

  it('Bearer inválido → 401 (não cai para a sessão)', async () => {
    mocks.validateSession.mockResolvedValue(true)
    const res = await msgPost(
      makeRequest(`${base}/messages`, { method: 'POST', body: { content: 'Olá' }, headers: { authorization: 'Bearer chave-errada' } }),
      ctx
    )
    expect(res.status).toBe(401)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })

  it('cookie de sessão inválido (validateSession=false) → 401', async () => {
    const res = await call(msgPost as Handler, `${base}/messages`, 'POST', { content: 'Olá' })
    expect(res.status).toBe(401)
  })
})
