/**
 * Cliente das rotas /api/leads/* (painel de leads em /atendimento/leads).
 * Com token de atendente envia X-Attendant-Token; sem token usa o cookie de sessão (admin).
 */
import { attendantFetch } from '@/lib/attendant-fetch'
import type { LeadBoardResponse, LeadEvent, LeadImportResult, LeadStatus } from '@/lib/leads/constants'

export class LeadApiError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
}

async function parse<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg = (data as { error?: string }).error || `Erro ${res.status}`
    throw new LeadApiError(msg, res.status)
  }
  return data as T
}

export interface RegisterLeadEventInput {
  lead_phone: string
  status: LeadStatus
  occurred_at?: string
  note?: string
}

export interface PatchLeadPayload {
  nome?: string
  prioridade?: string
  pedido?: string
  texto_pronto?: string
  oculto?: boolean
}

export const leadBoardService = {
  getBoard: async (token: string | null) => parse<LeadBoardResponse>(await attendantFetch(token, '/api/leads/board')),

  registerEvent: async (token: string | null, input: RegisterLeadEventInput) =>
    parse<{ event: LeadEvent }>(
      await attendantFetch(token, '/api/leads/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
    ),

  /** Só admin (sessão). */
  patchLead: async (phone: string, payload: PatchLeadPayload) =>
    parse<{ lead: unknown }>(
      await attendantFetch(null, `/api/leads/board/${encodeURIComponent(phone)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    ),

  /** Só admin (sessão). Envia o JSON do gerador como veio do arquivo. */
  importJson: async (jsonText: string) =>
    parse<LeadImportResult>(
      await attendantFetch(null, '/api/leads/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: jsonText,
      })
    ),
}
