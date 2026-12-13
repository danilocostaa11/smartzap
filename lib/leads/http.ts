/**
 * Helpers HTTP das rotas /api/leads/* (sempre Cache-Control: no-store).
 */
import { NextResponse } from 'next/server'
import { LeadRepoUnavailableError } from './repo'
import { ImportFormatError, LeadConflictError, LeadNotFoundError } from './service'

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

export function leadsJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS })
}

/** Converte erros conhecidos em resposta; nunca expõe detalhes internos do banco. */
export function leadsError(error: unknown, scope: string): NextResponse {
  if (error instanceof LeadNotFoundError) return leadsJson({ error: 'Lead não encontrado' }, 404)
  if (error instanceof LeadConflictError) {
    return leadsJson({ error: error.message, code: 'conflict', current: error.current }, 409)
  }
  if (error instanceof ImportFormatError) return leadsJson({ error: error.message }, 400)
  if (error instanceof LeadRepoUnavailableError) return leadsJson({ error: 'Banco de dados indisponível' }, 503)
  console.error(`[leads] ${scope}:`, error)
  return leadsJson({ error: 'Erro interno' }, 500)
}
