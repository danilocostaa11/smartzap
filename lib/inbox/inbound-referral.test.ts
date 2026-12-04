import { describe, it, expect } from 'vitest'
import { sanitizeInboundReferral } from './inbound-referral'

describe('sanitizeInboundReferral', () => {
  it('mantém só os campos úteis do referral da Meta (strings)', () => {
    expect(
      sanitizeInboundReferral({
        source_url: 'https://fb.example.test/ad',
        source_id: '120000000001',
        source_type: 'ad',
        headline: '  Lotes no lago ',
        body: 'texto longo do anúncio',
        media_type: 'image',
        image_url: 'https://cdn.example.test/x.jpg',
        ctwa_clid: 'clid-ficticio',
        extra: { nested: true },
      })
    ).toEqual({
      source_url: 'https://fb.example.test/ad',
      source_id: '120000000001',
      source_type: 'ad',
      headline: 'Lotes no lago',
      media_type: 'image',
      ctwa_clid: 'clid-ficticio',
    })
  })

  it('sem referral → null', () => {
    expect(sanitizeInboundReferral(undefined)).toBeNull()
    expect(sanitizeInboundReferral({})).toBeNull()
    expect(sanitizeInboundReferral('x')).toBeNull()
  })
})
