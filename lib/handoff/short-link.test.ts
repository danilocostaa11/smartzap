import { describe, it, expect, vi, beforeEach } from 'vitest'

const store = new Map<string, string>()
vi.mock('@/lib/redis', () => ({
  redis: {
    set: vi.fn(async (k: string, v: string, o?: { nx?: boolean }) => {
      if (o?.nx && store.has(k)) return null
      store.set(k, v)
      return 'OK'
    }),
    get: vi.fn(async (k: string) => store.get(k) ?? null),
  },
}))

const WA = 'https://wa.me/5511900000000?text=Oi%2C%20tudo%20bem%3F'

describe('short-link', () => {
  beforeEach(() => store.clear())

  it('cria link curto no domínio do app e resolve para o wa.me', async () => {
    const { createLeadShortLink, resolveLeadShortLink } = await import('./short-link')
    const short = (await createLeadShortLink(WA, 'https://app.example.test/'))!
    expect(short).toMatch(/^https:\/\/app\.example\.test\/w\/[A-Za-z0-9_-]{12}$/)
    expect(short).not.toContain('5511')
    const code = short.split('/w/')[1]
    expect(await resolveLeadShortLink(code)).toBe(WA)
  })

  it('códigos são diferentes a cada chamada', async () => {
    const { createLeadShortLink } = await import('./short-link')
    const a = await createLeadShortLink(WA, 'https://app.example.test')
    const b = await createLeadShortLink(WA, 'https://app.example.test')
    expect(a).not.toBe(b)
  })

  it('recusa alvo que não é wa.me e sem appUrl', async () => {
    const { createLeadShortLink } = await import('./short-link')
    expect(await createLeadShortLink('https://evil.example/x', 'https://app.example.test')).toBeNull()
    expect(await createLeadShortLink(WA, null)).toBeNull()
  })

  it('código inválido ou desconhecido não resolve', async () => {
    const { resolveLeadShortLink } = await import('./short-link')
    expect(await resolveLeadShortLink('abc')).toBeNull()
    expect(await resolveLeadShortLink('../../etc/pa')).toBeNull()
    expect(await resolveLeadShortLink('AAAAAAAAAAAA')).toBeNull()
  })

  it('alvo adulterado no Redis não redireciona', async () => {
    const { resolveLeadShortLink, SHORT_LINK_PREFIX } = await import('./short-link')
    store.set(`${SHORT_LINK_PREFIX}BBBBBBBBBBBB`, 'https://evil.example/x')
    expect(await resolveLeadShortLink('BBBBBBBBBBBB')).toBeNull()
  })
})
