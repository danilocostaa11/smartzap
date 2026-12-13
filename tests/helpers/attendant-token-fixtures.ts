/**
 * Tokens de atendente fictícios + fake mínimo do Supabase para `attendant_tokens`
 * (usado com vi.mock('@/lib/supabase') nos testes de permissão).
 */
import { NextRequest } from 'next/server'

export interface FakeTokenRow {
  id: string
  name: string
  permissions: Record<string, unknown>
  is_active: boolean
  expires_at: string | null
}

export const TOKENS: Record<string, FakeTokenRow> = {
  tok_leads_only_000000000001: {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Corretora Teste',
    permissions: { canView: true, canReply: false, canHandoff: false, leadsOnly: true },
    is_active: true,
    expires_at: null,
  },
  tok_leads_only_b_0000000007: {
    id: '00000000-0000-4000-8000-000000000007',
    name: 'Corretor B Teste',
    permissions: { canView: true, canReply: false, canHandoff: false, leadsOnly: true },
    is_active: true,
    expires_at: null,
  },
  tok_full_000000000000000002: {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Gestor Teste',
    permissions: { canView: true, canReply: true, canHandoff: true },
    is_active: true,
    expires_at: null,
  },
  tok_view_only_0000000000003: {
    id: '00000000-0000-4000-8000-000000000003',
    name: 'Somente Leitura',
    permissions: { canView: true, canReply: false, canHandoff: false },
    is_active: true,
    expires_at: null,
  },
  tok_inactive_00000000000004: {
    id: '00000000-0000-4000-8000-000000000004',
    name: 'Desativado',
    permissions: { canView: true, canReply: true, canHandoff: true, leadsOnly: true },
    is_active: false,
    expires_at: null,
  },
  tok_expired_000000000000005: {
    id: '00000000-0000-4000-8000-000000000005',
    name: 'Expirado',
    permissions: { canView: true, canReply: true, canHandoff: true, leadsOnly: true },
    is_active: true,
    expires_at: '2020-01-01T00:00:00Z',
  },
  tok_no_view_000000000000006: {
    id: '00000000-0000-4000-8000-000000000006',
    name: 'Sem Visualizar',
    permissions: { canView: false, canReply: false, canHandoff: false, leadsOnly: true },
    is_active: true,
    expires_at: null,
  },
}

export const T = {
  leadsOnly: 'tok_leads_only_000000000001',
  leadsOnlyB: 'tok_leads_only_b_0000000007',
  full: 'tok_full_000000000000000002',
  viewOnly: 'tok_view_only_0000000000003',
  inactive: 'tok_inactive_00000000000004',
  expired: 'tok_expired_000000000000005',
  noView: 'tok_no_view_000000000000006',
  unknown: 'tok_unknown_000000000000099',
}

export function createTokenDb() {
  return {
    from(table: string) {
      if (table !== 'attendant_tokens') throw new Error(`tabela inesperada no teste: ${table}`)
      let wanted = ''
      const builder = {
        select: () => builder,
        eq: (_col: string, value: string) => {
          wanted = value
          return builder
        },
        maybeSingle: async () => ({ data: TOKENS[wanted] ?? null, error: null }),
      }
      return builder
    },
  }
}

export function makeRequest(
  url: string,
  opts: { method?: string; token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {}
): NextRequest {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.token !== undefined) headers['x-attendant-token'] = opts.token
  let body: string | undefined
  if (opts.rawBody !== undefined) body = opts.rawBody
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['content-type'] = 'application/json'
  }
  return new NextRequest(new URL(url, 'http://localhost').toString(), { method: opts.method ?? 'GET', headers, body })
}
