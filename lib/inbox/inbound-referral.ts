/**
 * Referral de anúncio Click-to-WhatsApp (Meta).
 *
 * Quando o lead chega por um anúncio, a Meta manda `message.referral` no webhook.
 * Guardamos um subset no payload JSON da mensagem do inbox (`inbox_messages.payload.referral`),
 * sem migração de banco, para usar como "origem" (ex.: aviso de handoff).
 */

/** Campos do `referral` da Meta (Click-to-WhatsApp) que guardamos no payload da mensagem. */
export interface InboundReferral {
  source_type?: string
  source_id?: string
  source_url?: string
  headline?: string
  media_type?: string
  ctwa_clid?: string
}

/**
 * Extrai do `message.referral` da Meta só os campos úteis para origem/atribuição
 * (strings curtas). Retorna null se não houver referral.
 */
export function sanitizeInboundReferral(raw: unknown): InboundReferral | null {
  if (!raw || typeof raw !== 'object') return null
  const source = raw as Record<string, unknown>
  const out: InboundReferral = {}
  for (const key of ['source_type', 'source_id', 'source_url', 'headline', 'media_type', 'ctwa_clid'] as const) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) out[key] = value.trim().slice(0, 500)
  }
  return Object.keys(out).length > 0 ? out : null
}
