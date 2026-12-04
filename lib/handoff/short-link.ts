import { randomBytes } from 'node:crypto'
import { redis } from '@/lib/redis'

/**
 * Link curto para o wa.me do lead, servido pelo próprio SmartZap em /w/<código>.
 * - O telefone do lead não sai para encurtadores de terceiros.
 * - Código aleatório de 12 caracteres (72 bits): não dá para adivinhar nem enumerar.
 * - Não existe listagem: só resolve um código exato. Expira em 30 dias.
 */
export const SHORT_LINK_PREFIX = 'handoff:wlink:'
export const SHORT_LINK_TTL_SECONDS = 30 * 24 * 60 * 60
const CODE_RE = /^[A-Za-z0-9_-]{12}$/
const ALLOWED_TARGET = /^https:\/\/wa\.me\/\d{10,15}(\?text=[^\s]*)?$/

export function isValidShortCode(code: string): boolean {
  return CODE_RE.test(code)
}

export function isAllowedShortLinkTarget(url: string): boolean {
  return ALLOWED_TARGET.test(url)
}

/** Cria o link curto. Retorna null se não der (sem Redis, alvo não permitido, erro). */
export async function createLeadShortLink(target: string, appUrl: string | null): Promise<string | null> {
  if (!redis || !appUrl || !isAllowedShortLinkTarget(target)) return null
  try {
    const code = randomBytes(9).toString('base64url')
    const ok = await redis.set(`${SHORT_LINK_PREFIX}${code}`, target, { nx: true, ex: SHORT_LINK_TTL_SECONDS })
    if (ok !== 'OK') return null
    return `${appUrl.replace(/\/+$/, '')}/w/${code}`
  } catch {
    return null
  }
}

/** Resolve um código exato. Retorna null para código inválido, expirado ou alvo não permitido. */
export async function resolveLeadShortLink(code: string): Promise<string | null> {
  if (!redis || !isValidShortCode(code)) return null
  try {
    const target = await redis.get<string>(`${SHORT_LINK_PREFIX}${code}`)
    return typeof target === 'string' && isAllowedShortLinkTarget(target) ? target : null
  } catch {
    return null
  }
}
