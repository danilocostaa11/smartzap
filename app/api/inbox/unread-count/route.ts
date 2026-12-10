/**
 * GET /api/inbox/unread-count — total de conversas abertas com mensagens não lidas.
 *
 * Substitui a leitura direta que o navegador fazia em `inbox_conversations`
 * com a chave publicável (que exigia a policy anônima `USING (true)`).
 * Só admin (sessão ou API key); token de atendente → 403; sem auth → 401.
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireInboxAdmin } from '@/lib/attendant-auth'
import { getSupabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const denied = await requireInboxAdmin(request)
  if (denied) return denied

  const supabase = getSupabaseAdmin()
  if (!supabase) {
    return NextResponse.json({ error: 'Supabase não configurado' }, { status: 503 })
  }

  const { count, error } = await supabase
    .from('inbox_conversations')
    .select('id', { count: 'exact', head: true })
    .gt('unread_count', 0)
    .eq('status', 'open')

  if (error) {
    console.error('[unread-count] Falha ao contar conversas não lidas:', error.message)
    return NextResponse.json({ error: 'Falha ao contar não lidas' }, { status: 500 })
  }

  return NextResponse.json(
    { count: count ?? 0 },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}
