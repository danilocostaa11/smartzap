/**
 * PATCH /api/leads/board/[phone] — SÓ admin (sessão). Edita prioridade, pedido,
 * texto pronto, nome e oculto. Cria a linha em lead_board se o lead veio do inbox.
 * Cada campo alterado vai para a trilha (lead_board_changes) com o autor do acesso.
 * Controle otimista: com `versao` (LeadItem.versao), se outra pessoa salvou antes → 409
 * `{error, code:'conflict', current}` e nada é gravado.
 */
import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireLeadsAccess } from '@/lib/attendant-auth'
import { leadsError, leadsJson } from '@/lib/leads/http'
import { getLeadRepo } from '@/lib/leads/repo'
import { patchLead } from '@/lib/leads/service'

export const dynamic = 'force-dynamic'

const patchSchema = z
  .object({
    nome: z.string().max(200).optional(),
    prioridade: z.string().trim().min(1).max(20).optional(),
    pedido: z.string().max(2000).optional(),
    texto_pronto: z.string().max(4000).optional(),
    oculto: z.boolean().optional(),
    /** Versão (updated_at) vista pela tela; diferente da atual → 409 sem gravar. */
    versao: z.string().max(64).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'versao'), { message: 'Nenhum campo para atualizar' })

interface RouteParams {
  params: Promise<{ phone: string }>
}

export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const actor = await requireLeadsAccess(request, { adminOnly: true })
  if (actor instanceof NextResponse) return actor

  const body = await request.json().catch(() => null)
  const parsed = patchSchema.safeParse(body)
  if (!parsed.success) return leadsJson({ error: 'Dados inválidos', details: parsed.error.flatten() }, 400)

  try {
    const { phone } = await params
    const lead = await patchLead(getLeadRepo(), phone, parsed.data, actor)
    return leadsJson({ lead })
  } catch (error) {
    return leadsError(error, 'PATCH board')
  }
}
