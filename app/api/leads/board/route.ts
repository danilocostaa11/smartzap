/**
 * GET /api/leads/board — configuração + leads + histórico (mais recente primeiro).
 * Auth própria (proxy deixa passar /api/leads): token de atendente (X-Attendant-Token,
 * com canView) OU sessão admin. Atendente não recebe leads ocultos.
 */
import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { requireLeadsAccess } from '@/lib/attendant-auth'
import { leadsError, leadsJson } from '@/lib/leads/http'
import { getLeadRepo } from '@/lib/leads/repo'
import { getBoard } from '@/lib/leads/service'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const actor = await requireLeadsAccess(request, { adminOnly: false })
  if (actor instanceof NextResponse) return actor
  try {
    return leadsJson(await getBoard(getLeadRepo(), actor))
  } catch (error) {
    return leadsError(error, 'GET board')
  }
}
