/**
 * Normalização de telefone do painel de leads.
 * Chave do lead = só dígitos, com 55, forma canônica (nono dígito inserido
 * em celular BR antigo) — mesma regra de `canonicalPhoneDigits`.
 */
import { canonicalPhoneDigits } from '@/lib/handoff/handoff-alert-config'

/**
 * Normaliza para a chave do lead ou devolve null se não for um telefone BR válido.
 * Aceita "+55 (61) 9...", "61 9..." (sem DDI → assume 55), "5561...".
 */
export function normalizeLeadPhone(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  let digits = String(raw).replace(/\D/g, '')
  if (!digits) return null
  // Sem DDI: DDD + 8/9 dígitos
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith('55')) {
    digits = `55${digits}`
  }
  const canonical = canonicalPhoneDigits(digits)
  return /^55\d{10,11}$/.test(canonical) ? canonical : null
}

/**
 * Variantes de um telefone canônico como podem estar gravadas em
 * inbox_conversations.phone (com/sem "+", com/sem nono dígito).
 */
export function phoneStorageVariants(canonical: string): string[] {
  const out = new Set<string>([canonical, `+${canonical}`])
  if (canonical.length === 13 && canonical[4] === '9') {
    const old = `${canonical.slice(0, 4)}${canonical.slice(5)}`
    out.add(old)
    out.add(`+${old}`)
  }
  return [...out]
}
