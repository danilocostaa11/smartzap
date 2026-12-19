// @vitest-environment node
/**
 * scripts/check-anon-rest-access.mjs — verificação pós-migração de que a REST
 * com a chave publicável devolve 0 linhas/401 para conversas e mensagens.
 */
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error módulo .mjs sem tipos
import { classifyProbe, rejectNonAnonKey, runProbe, SENSITIVE_TABLES, tablesFromOpenApi } from '@/scripts/check-anon-rest-access.mjs'

describe('classifyProbe', () => {
  it('permissão negada (42501) em 401/403/400 → bloqueado', () => {
    expect(classifyProbe(401, { code: '42501' })).toBe('blocked')
    expect(classifyProbe(403, { code: '42501' })).toBe('blocked')
    expect(classifyProbe(400, { code: '42501' })).toBe('blocked')
  })
  it('tabela inexistente/não exposta → missing', () => {
    expect(classifyProbe(404, { code: 'PGRST205' })).toBe('missing')
    expect(classifyProbe(404, { code: '42P01' })).toBe('missing')
  })
  it('200 com [] → vazio (RLS sem policy)', () => {
    expect(classifyProbe(200, [])).toBe('empty')
  })
  it('200 com linhas → exposto', () => {
    expect(classifyProbe(200, [{ id: 1 }])).toBe('exposed')
  })
  it('chave inválida / URL errada / erro → inconclusivo (nunca falso OK)', () => {
    expect(classifyProbe(401, { message: 'Invalid API key' })).toBe('error')
    expect(classifyProbe(404, null)).toBe('error')
    expect(classifyProbe(403, null)).toBe('error')
    expect(classifyProbe(500, null)).toBe('error')
    expect(classifyProbe(200, { not: 'array' })).toBe('error')
  })
})

describe('rejectNonAnonKey', () => {
  const jwt = (payload: object) =>
    `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.assinatura-ficticia`
  it('recusa secret e JWT de service_role', () => {
    expect(rejectNonAnonKey('sb_secret_ficticia')).toMatch(/SECRET/)
    expect(rejectNonAnonKey(jwt({ role: 'service_role' }))).toMatch(/service_role/)
    expect(rejectNonAnonKey('eyJ.nao-e-json.x')).toMatch(/ilegível/)
  })
  it('aceita publicável e JWT anon', () => {
    expect(rejectNonAnonKey('sb_publishable_ficticia')).toBeNull()
    expect(rejectNonAnonKey(jwt({ role: 'anon' }))).toBeNull()
  })
})

describe('tablesFromOpenApi', () => {
  it('lista tabelas e ignora / e /rpc/*', () => {
    expect(tablesFromOpenApi({ paths: { '/': {}, '/rpc/x': {}, '/inbox_messages': {}, '/foo': {} } })).toEqual([
      'inbox_messages',
      'foo',
    ])
    expect(tablesFromOpenApi(null)).toEqual([])
  })
})

describe('runProbe', () => {
  it('inclui conversas e mensagens e envia só o header apikey', async () => {
    expect(SENSITIVE_TABLES).toEqual(expect.arrayContaining(['inbox_conversations', 'inbox_messages', 'contacts', 'attendant_tokens']))
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers })
      if (url.endsWith('/rest/v1/')) return new Response(JSON.stringify({ paths: { '/extra_table': {} } }), { status: 200 })
      if (url.includes('/inbox_messages')) return new Response('[]', { status: 200 })
      if (url.includes('/extra_table')) return new Response('[{"id":1}]', { status: 200 })
      return new Response('{"code":"42501"}', { status: 401 })
    })
    const out = await runProbe({ url: 'https://exemplo.invalid/', key: 'chave-ficticia', fetchImpl, tables: ['inbox_conversations', 'inbox_messages'] })
    expect(out.discovered).toEqual(['extra_table'])
    expect(out.results).toEqual([
      { table: 'inbox_conversations', status: 401, result: 'blocked' },
      { table: 'inbox_messages', status: 200, result: 'empty' },
      { table: 'extra_table', status: 200, result: 'exposed' },
    ])
    for (const s of seen) {
      expect(s.headers.apikey).toBe('chave-ficticia')
      expect(s.headers.Authorization).toBeUndefined()
    }
    expect(seen[1].url).toBe('https://exemplo.invalid/rest/v1/inbox_conversations?select=*&limit=1')
  })

  it('erro de rede vira resultado "error" (inconclusivo, não "ok")', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline')
    })
    const out = await runProbe({ url: 'https://exemplo.invalid', key: 'k', fetchImpl, tables: ['inbox_messages'] })
    expect(out.openApiStatus).toBe(-1)
    expect(out.results).toEqual([{ table: 'inbox_messages', status: -1, result: 'error' }])
  })
})
