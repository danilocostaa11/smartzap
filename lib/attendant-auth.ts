/**
 * Autenticação/autorização das rotas usadas pela área /atendimento e pelo painel de leads.
 *
 * Quem pode chamar:
 * - Admin: sessão de cookie válida (`validateSession`, a mesma das páginas protegidas)
 *   ou, onde permitido, API key (`SMARTZAP_API_KEY`/`SMARTZAP_ADMIN_KEY`, usada pelo MCP).
 * - Atendente: header `X-Attendant-Token` com token de `attendant_tokens`
 *   ativo e não expirado. As permissões (`canView`, `canReply`, `canHandoff`, `leadsOnly`)
 *   são verificadas AQUI, no servidor — a UI só esconde botões.
 *
 * Se o header de token estiver presente, a requisição é tratada como atendente
 * (mesmo que exista cookie de admin no aparelho): vale sempre a permissão mais restrita.
 */
import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { verifyApiKey } from '@/lib/auth'
import { getSupabaseAdmin } from '@/lib/supabase'
import { validateSession } from '@/lib/user-auth'
import type { AttendantPermissions } from '@/types'

export const ATTENDANT_TOKEN_HEADER = 'x-attendant-token'

export type AttendantPermissionKey = 'canView' | 'canReply' | 'canHandoff'

export interface NormalizedAttendantPermissions {
  canView: boolean
  canReply: boolean
  canHandoff: boolean
  leadsOnly: boolean
}

export type RequestActor =
  | { kind: 'admin'; via: 'session' | 'api_key' }
  | { kind: 'attendant'; id: string; name: string; permissions: NormalizedAttendantPermissions }

const NO_STORE = { 'Cache-Control': 'no-store' }

/** 401 genérico (não revela se o token existe, está inativo ou expirou). */
export function unauthorized(): NextResponse {
  return NextResponse.json({ error: 'Não autorizado' }, { status: 401, headers: NO_STORE })
}

export function forbidden(message = 'Sem permissão para esta ação'): NextResponse {
  return NextResponse.json({ error: message }, { status: 403, headers: NO_STORE })
}

/** Só `true` explícito conta (JSON malformado/ausente = sem permissão). */
export function normalizePermissions(raw: unknown): NormalizedAttendantPermissions {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Partial<AttendantPermissions> & { leadsOnly?: unknown }
  return {
    canView: p.canView === true,
    canReply: p.canReply === true,
    canHandoff: p.canHandoff === true,
    leadsOnly: p.leadsOnly === true,
  }
}

const TOKEN_FORMAT = /^[A-Za-z0-9_-]{16,200}$/

/** Busca o token e confere ativo/expiração. null = inválido (qualquer motivo). */
export async function lookupAttendantToken(
  token: string
): Promise<{ id: string; name: string; permissions: NormalizedAttendantPermissions } | null> {
  if (!TOKEN_FORMAT.test(token)) return null
  const db = getSupabaseAdmin()
  if (!db) return null
  const { data, error } = await db
    .from('attendant_tokens')
    .select('id,name,permissions,is_active,expires_at')
    .eq('token', token)
    .maybeSingle()
  if (error || !data) return null
  const row = data as { id: string; name: string; permissions: unknown; is_active: boolean; expires_at: string | null }
  if (row.is_active !== true) return null
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null
  const name = String(row.name || '').trim()
  if (!name) return null
  return { id: row.id, name, permissions: normalizePermissions(row.permissions) }
}

export function hasAttendantTokenHeader(request: NextRequest | Request): boolean {
  return request.headers.has(ATTENDANT_TOKEN_HEADER)
}

/**
 * Identifica quem está chamando. Devolve NextResponse (401) quando não autenticado.
 */
export async function resolveRequestActor(
  request: NextRequest | Request,
  opts: { allowApiKey: boolean }
): Promise<RequestActor | NextResponse> {
  if (hasAttendantTokenHeader(request)) {
    const token = (request.headers.get(ATTENDANT_TOKEN_HEADER) || '').trim()
    if (!token) return unauthorized()
    const attendant = await lookupAttendantToken(token)
    if (!attendant) return unauthorized()
    return { kind: 'attendant', ...attendant }
  }

  // Só "Bearer ..." ou X-API-Key contam como API key; outro Authorization (ex.: Basic de um
  // proxy de staging) não derruba a sessão do navegador.
  const authz = request.headers.get('authorization') || ''
  const hasApiKeyHeader = authz.startsWith('Bearer ') || request.headers.has('x-api-key')
  if (hasApiKeyHeader && opts.allowApiKey) {
    const auth = await verifyApiKey(request as NextRequest)
    return auth.valid ? { kind: 'admin', via: 'api_key' } : unauthorized()
  }

  const ok = await validateSession()
  return ok ? { kind: 'admin', via: 'session' } : unauthorized()
}

/**
 * Rotas de conversa usadas por /atendimento (ler, enviar, assumir, devolver, handoff).
 * Admin (sessão ou API key) pode tudo; atendente precisa da permissão pedida
 * e NÃO pode ter `leadsOnly`.
 */
export async function requireConversationAccess(
  request: NextRequest | Request,
  permission: AttendantPermissionKey
): Promise<NextResponse | null> {
  const actor = await resolveRequestActor(request, { allowApiKey: true })
  if (actor instanceof NextResponse) return actor
  if (actor.kind === 'admin') return null
  if (actor.permissions.leadsOnly) return forbidden('Este link dá acesso apenas ao painel de leads')
  if (!actor.permissions[permission]) return forbidden()
  return null
}

/**
 * Rotas do inbox que são só do painel admin (editar/excluir conversa, pausar, retomar, listar).
 * Token de atendente → 403; sem sessão/API key → 401.
 */
export async function requireInboxAdmin(request: NextRequest | Request): Promise<NextResponse | null> {
  const actor = await resolveRequestActor(request, { allowApiKey: true })
  if (actor instanceof NextResponse) return actor
  if (actor.kind !== 'admin') return forbidden()
  return null
}

/**
 * Rotas /api/leads/*: token de atendente (com canView) OU sessão admin.
 * `adminOnly` → atendente recebe 403. API key não é aceita aqui.
 */
export async function requireLeadsAccess(
  request: NextRequest | Request,
  opts: { adminOnly: boolean }
): Promise<RequestActor | NextResponse> {
  const actor = await resolveRequestActor(request, { allowApiKey: false })
  if (actor instanceof NextResponse) return actor
  if (actor.kind === 'attendant') {
    if (opts.adminOnly) return forbidden()
    if (!actor.permissions.canView) return forbidden()
  }
  return actor
}
