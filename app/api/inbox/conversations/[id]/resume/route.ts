/**
 * T065: Resume Automation endpoint
 * Immediately resumes AI automation for a conversation
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireSupabaseAdmin } from '@/lib/supabase-server-admin'
import { requireInboxAdmin } from '@/lib/attendant-auth'

interface RouteContext {
  params: Promise<{ id: string }>
}

export async function POST(request: NextRequest, context: RouteContext) {
  // Auth no servidor (sessão/API key ou token de atendente com permissão) — ver lib/attendant-auth.ts
  const denied = await requireInboxAdmin(request)
  if (denied) return denied

  try {
    const { id } = await context.params
    // Service role: o chamador já foi validado acima (lib/attendant-auth.ts)
    const supabase = requireSupabaseAdmin()

    // Clear pause fields
    const { data: conversation, error } = await supabase
      .from('inbox_conversations')
      .update({
        automation_paused_until: null,
        automation_paused_by: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single()

    if (error) {
      console.error('[resume] Database error:', error)

      if (error.code === 'PGRST116') {
        return NextResponse.json(
          { error: 'Conversa não encontrada' },
          { status: 404 }
        )
      }

      return NextResponse.json(
        { error: 'Erro ao resumir automação' },
        { status: 500 }
      )
    }

    return NextResponse.json({
      success: true,
      conversation,
      message: 'Automação resumida com sucesso',
    })
  } catch (error) {
    console.error('[resume] Error:', error)
    return NextResponse.json(
      { error: 'Erro interno do servidor' },
      { status: 500 }
    )
  }
}
