/**
 * POST /api/leads/events — registra um contato (evento SÓ DE INCLUSÃO).
 * Token de atendente (canView) OU sessão admin. O nome gravado vem do token
 * (ou "admin"), nunca do corpo da requisição.
 */
import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireLeadsAccess } from '@/lib/attendant-auth'
import { LEAD_NEXT_STEP_MAX, LEAD_STATUSES } from '@/lib/leads/constants'
import { leadsError, leadsJson } from '@/lib/leads/http'
import { getLeadRepo } from '@/lib/leads/repo'
import { registerEvent } from '@/lib/leads/service'

export const dynamic = 'force-dynamic'

const MAX_FUTURE_MS = 24 * 3600 * 1000
const MAX_PAST_MS = 365 * 24 * 3600 * 1000
const MAX_BODY_BYTES = 16 * 1024

const eventSchema = z.object({
  lead_phone: z.string().min(8).max(30),
  status: z.enum(LEAD_STATUSES),
  occurred_at: z
    .string()
    .max(40)
    .refine((v) => {
      const t = new Date(v).getTime()
      return !Number.isNaN(t) && t > Date.now() - MAX_PAST_MS && t < Date.now() + MAX_FUTURE_MS
    }, 'Data inválida')
    .optional(),
  note: z.string().max(1000).optional(),
  next_step: z.string().max(LEAD_NEXT_STEP_MAX).optional(),
})

export async function POST(request: NextRequest) {
  const actor = await requireLeadsAccess(request, { adminOnly: false })
  if (actor instanceof NextResponse) return actor

  if (Number(request.headers.get('content-length') || 0) > MAX_BODY_BYTES) {
    return leadsJson({ error: 'Requisição grande demais' }, 413)
  }
  const body = await request.json().catch(() => null)
  const parsed = eventSchema.safeParse(body)
  if (!parsed.success) return leadsJson({ error: 'Dados inválidos', details: parsed.error.flatten() }, 400)

  try {
    const event = await registerEvent(getLeadRepo(), actor, parsed.data)
    return leadsJson({ event }, 201)
  } catch (error) {
    return leadsError(error, 'POST events')
  }
}
