/**
 * Estado de sincronização do painel de leads ("como planilha online"):
 * - salvamento: "Salvando…", "Salvo às HH:MM", "Falha ao salvar: …" (fica até o próximo sucesso);
 * - atualização: "Atualizado às HH:MM:SS" ou "Sem atualizar desde HH:MM (sem conexão)".
 * Funções puras (testadas em lead-sync-status.test.ts); o hook useLeadBoard guarda o estado.
 */

export interface SaveState {
  /** Gravações em andamento. */
  pending: number
  /** Momento (ms) da última gravação confirmada pelo servidor. */
  lastSavedAt: number | null
  /** Mensagem da última falha (limpa no próximo sucesso). */
  lastError: string | null
}

export type SaveAction =
  | { type: 'start' }
  | { type: 'success'; at: number }
  | { type: 'error'; message: string }
  | { type: 'dismiss' }

export const INITIAL_SAVE_STATE: SaveState = { pending: 0, lastSavedAt: null, lastError: null }

export function saveReducer(state: SaveState, action: SaveAction): SaveState {
  switch (action.type) {
    case 'start':
      return { ...state, pending: state.pending + 1 }
    case 'success':
      return { pending: Math.max(0, state.pending - 1), lastSavedAt: action.at, lastError: null }
    case 'error':
      return { ...state, pending: Math.max(0, state.pending - 1), lastError: action.message || 'Erro ao salvar' }
    case 'dismiss':
      return { ...state, lastError: null }
  }
}

export type SaveTone = 'idle' | 'saving' | 'saved' | 'error'

function hhmm(ms: number, withSeconds = false): string {
  return new Date(ms).toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  })
}

export function describeSaveState(state: SaveState): { tone: SaveTone; label: string } {
  if (state.pending > 0) return { tone: 'saving', label: 'Salvando…' }
  if (state.lastError) return { tone: 'error', label: `Falha ao salvar: ${state.lastError}` }
  if (state.lastSavedAt) return { tone: 'saved', label: `Salvo às ${hhmm(state.lastSavedAt)}` }
  return { tone: 'idle', label: '' }
}

export interface SyncInput {
  online: boolean
  /** A última busca falhou. */
  isError: boolean
  /** Momento (ms) da última busca bem-sucedida (0 = nunca). */
  lastSuccessAt: number
  now: number
  /** Intervalo de atualização; 3 intervalos sem sucesso = desatualizado. */
  refreshMs: number
}

export function describeSyncState(input: SyncInput): { stale: boolean; label: string } {
  const since = input.lastSuccessAt ? hhmm(input.lastSuccessAt) : '—'
  if (!input.online) return { stale: true, label: `Sem internet — sem atualizar desde ${since}` }
  if (input.isError) return { stale: true, label: `Falha ao atualizar — sem atualizar desde ${since}` }
  if (input.lastSuccessAt && input.now - input.lastSuccessAt > input.refreshMs * 3) {
    return { stale: true, label: `Sem atualizar desde ${since}` }
  }
  return { stale: false, label: input.lastSuccessAt ? `Atualizado às ${hhmm(input.lastSuccessAt, true)}` : '' }
}
