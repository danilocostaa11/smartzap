/**
 * POST /api/leads/import — SÓ admin (sessão). Recebe o JSON do gerador do painel HTML
 * ({projeto,titulo,atualizado,prioridades,nota,leads:[...]}) e faz upsert por telefone.
 * `atendimento` vira evento "importado" com import_hash (reimportar não duplica).
 */
import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { requireLeadsAccess } from '@/lib/attendant-auth'
import { leadsError, leadsJson } from '@/lib/leads/http'
import { getLeadRepo } from '@/lib/leads/repo'
import { importLeads } from '@/lib/leads/service'

export const dynamic = 'force-dynamic'

const MAX_BYTES = 5 * 1024 * 1024

export async function POST(request: NextRequest) {
  const actor = await requireLeadsAccess(request, { adminOnly: true })
  if (actor instanceof NextResponse) return actor

  if (Number(request.headers.get('content-length') || 0) > MAX_BYTES) {
    return leadsJson({ error: 'Arquivo grande demais (máx. 5 MB)' }, 413)
  }
  const text = await request.text().catch(() => '')
  if (!text || new TextEncoder().encode(text).length > MAX_BYTES) return leadsJson({ error: 'Arquivo vazio ou grande demais (máx. 5 MB)' }, 400)
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return leadsJson({ error: 'JSON inválido' }, 400)
  }

  try {
    return leadsJson(await importLeads(getLeadRepo(), payload as Record<string, unknown>))
  } catch (error) {
    return leadsError(error, 'POST import')
  }
}
