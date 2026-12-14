/**
 * Cliente das rotas /api/leads/* (painel de leads em /atendimento/leads).
 * Com token de atendente envia X-Attendant-Token; sem token usa o cookie de sessão (admin).
 */
import { attendantFetch } from '@/lib/attendant-fetch'
import type { LeadBoardResponse, LeadEvent, LeadImportResult, LeadStatus } from '@/lib/leads/constants'

export class LeadApiError extends Error {
  constructor(message: string, public status: number, public body: unknown = null) {
    super(message)
  }
}

/** 409 do PATCH: outra pessoa salvou antes; `current` é o estado atual no servidor. */
export function conflictStateOf(err: unknown): LeadConflictState | null {
  if (!(err instanceof LeadApiError) || err.status !== 409) return null
  const current = (err.body as { current?: LeadConflictState | null } | null)?.current
  return current ?? null
}

async function parse<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const fallback =
      res.status === 503 ? 'Sem conexão com o servidor. Nada foi salvo — tente de novo.' : `Erro ${res.status}`
    const msg = (data as { error?: string }).error || fallback
    throw new LeadApiError(msg, res.status, data)
  }
  return data as T
}

/** fetch que transforma falha de rede em LeadApiError (status 0) com mensagem clara. */
async function request(token: string | null, input: string, init?: RequestInit): Promise<Response> {
  try {
    return await attendantFetch(token, input, init)
  } catch {
    throw new LeadApiError('Sem conexão com a internet. Nada foi salvo — tente de novo.', 0)
  }
}

export interface RegisterLeadEventInput {
  lead_phone: string
  status: LeadStatus
  occurred_at?: string
  note?: string
  /** Próximo passo combinado (opcional). */
  next_step?: string
}

export interface PatchLeadPayload {
  nome?: string
  prioridade?: string
  pedido?: string
  texto_pronto?: string
  oculto?: boolean
  /** LeadItem.versao de quando a edição foi aberta (controle otimista → 409 se mudou). */
  versao?: string | null
}

export interface LeadConflictState {
  phone: string
  nome: string
  prioridade: string
  pedido: string
  texto_modelo: string
  oculto: boolean
  versao: string | null
  updated_at: string | null
  updated_by: string | null
}

export const leadBoardService = {
  getBoard: async (token: string | null) => parse<LeadBoardResponse>(await request(token, '/api/leads/board')),

  registerEvent: async (token: string | null, input: RegisterLeadEventInput) =>
    parse<{ event: LeadEvent }>(
      await request(token, '/api/leads/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
    ),

  /**
   * Só admin (a rota recusa atendente com 403). Envia o token quando houver, para a
   * requisição ser identificada como a mesma pessoa da tela (nunca "vira" admin pelo cookie).
   */
  patchLead: async (token: string | null, phone: string, payload: PatchLeadPayload) =>
    parse<{ lead: unknown }>(
      await request(token, `/api/leads/board/${encodeURIComponent(phone)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    ),

  /** Só admin (sessão). Envia o JSON do gerador como veio do arquivo. */
  importJson: async (token: string | null, jsonText: string) =>
    parse<LeadImportResult>(
      await request(token, '/api/leads/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: jsonText,
      })
    ),
}
