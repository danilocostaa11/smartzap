/**
 * Clientes Supabase de servidor para dados do painel.
 *
 * `lib/supabase-server.ts` (createClient) usa a chave publicável: como o app não
 * tem Supabase Auth, ele roda como role `anon` e só lia inbox/contatos/campanhas
 * por causa das policies anônimas `USING (true)` — removidas por segurança.
 * Código de servidor que lê/grava essas tabelas deve usar o service role,
 * SEMPRE depois de checar a autenticação do chamador.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { getSupabaseAdmin } from '@/lib/supabase'
import { validateSession } from '@/lib/user-auth'

/**
 * Service role para rotas que JÁ validaram o chamador (requireInboxAdmin,
 * requireConversationAccess…). Lança erro se o Supabase não estiver configurado.
 */
export function requireSupabaseAdmin(): SupabaseClient {
  const client = getSupabaseAdmin()
  if (!client) throw new Error('Supabase não configurado')
  return client
}

/**
 * Para Server Components/Server Actions do dashboard: devolve o service role
 * apenas se houver sessão admin válida (cookie `smartzap_session`); senão null.
 * Server Actions podem ser chamadas por POST direto, então a checagem é aqui
 * e não só no proxy.
 */
export async function getAdminClientForSession(): Promise<SupabaseClient | null> {
  if (!(await validateSession())) return null
  return getSupabaseAdmin()
}
