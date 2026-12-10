/**
 * Cliente: anexa o token do link de atendente (header X-Attendant-Token) às chamadas
 * de API da área /atendimento. Sem token (admin logado), segue com o cookie de sessão.
 */
export const ATTENDANT_TOKEN_HEADER_NAME = 'X-Attendant-Token'

export function attendantHeaders(token: string | null | undefined, extra?: HeadersInit): Headers {
  const headers = new Headers(extra)
  if (token) headers.set(ATTENDANT_TOKEN_HEADER_NAME, token)
  return headers
}

export function attendantFetch(token: string | null | undefined, input: string, init: RequestInit = {}) {
  return fetch(input, { ...init, headers: attendantHeaders(token, init.headers), cache: 'no-store' })
}
