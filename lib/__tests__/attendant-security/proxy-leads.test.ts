// @vitest-environment node
/**
 * proxy.ts — ajustes do painel de leads:
 * - /api/leads/* chega à rota sem cookie (a rota autentica: token OU sessão)
 * - header X-Attendant-Token só abre caminho para /api/attendant/ e /api/inbox/conversations/
 * - /api/attendants (gestão de tokens) continua bloqueado sem sessão; só /validate é público
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { proxy } from '@/proxy'

const req = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(new URL(path, 'http://localhost').toString(), { headers })

const passed = (res: Response) => res.headers.get('x-middleware-next') === '1'

beforeEach(() => {
  vi.stubEnv('MASTER_PASSWORD', 'senha-ficticia')
  vi.stubEnv('SMARTZAP_API_KEY', 'chave-ficticia')
})
afterEach(() => vi.unstubAllEnvs())

describe('proxy — painel de leads e token de atendente', () => {
  it.each(['/api/leads/board', '/api/leads/events', '/api/leads/import', '/api/leads/board/5561999990001'])(
    '%s sem cookie chega à rota (auth na rota)',
    async (path) => {
      expect(passed(await proxy(req(path)))).toBe(true)
    }
  )

  it('página /atendimento/leads é pública (prefixo /atendimento)', async () => {
    expect(passed(await proxy(req('/atendimento/leads?token=x')))).toBe(true)
  })

  it('/api/attendants/validate é público; /api/attendants (lista de tokens) não', async () => {
    expect(passed(await proxy(req('/api/attendants/validate')))).toBe(true)
    expect((await proxy(req('/api/attendants'))).status).toBe(401)
    expect((await proxy(req('/api/attendants/abc'))).status).toBe(401)
  })

  it('header de token passa só nas rotas de conversa (que validam permissões)', async () => {
    const h = { 'x-attendant-token': 'qualquer' }
    expect(passed(await proxy(req('/api/attendant/conversations', h)))).toBe(true)
    expect(passed(await proxy(req('/api/inbox/conversations/abc/messages', h)))).toBe(true)
    for (const path of ['/api/inbox/conversations', '/api/inbox/labels', '/api/inbox/chat', '/api/contacts', '/api/settings', '/api/campaigns', '/api/attendants']) {
      expect((await proxy(req(path, h))).status).toBe(401)
    }
  })

  it('sem header e sem cookie, rotas de conversa continuam 401 no proxy', async () => {
    expect((await proxy(req('/api/attendant/conversations'))).status).toBe(401)
    expect((await proxy(req('/api/inbox/conversations/abc/messages'))).status).toBe(401)
  })
})

describe('proxy — /api/attendants/validate por igualdade exata', () => {
  it('sub-caminhos não ficam públicos', async () => {
    vi.stubEnv('MASTER_PASSWORD', 'senha-ficticia')
    expect((await proxy(req('/api/attendants/validate-x'))).status).toBe(401)
    expect((await proxy(req('/api/attendants/validate/abc'))).status).toBe(401)
  })
})
