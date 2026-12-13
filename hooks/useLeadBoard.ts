'use client'

/**
 * Controller do painel de leads: React Query + mutações + estado de salvamento.
 * "Como planilha online": busca a cada 10 s enquanto a aba está visível, e de novo ao voltar
 * para a aba/janela ou quando a internet volta. Tudo é gravado no servidor (sem cache local).
 */
import { useCallback, useEffect, useReducer, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { INITIAL_SAVE_STATE, saveReducer } from '@/components/attendant/leads/lead-sync-status'
import { leadBoardService, type PatchLeadPayload, type RegisterLeadEventInput } from '@/services/leadBoardService'

export const LEAD_BOARD_REFRESH_MS = 10_000

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'Erro inesperado'
}

/** navigator.onLine com eventos online/offline. */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false))
  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])
  return online
}

export function useLeadBoard(token: string | null, enabled = true) {
  const queryClient = useQueryClient()
  const queryKey = ['lead-board', token ?? 'session']
  const online = useOnline()
  const [save, dispatch] = useReducer(saveReducer, INITIAL_SAVE_STATE)

  const query = useQuery({
    queryKey,
    queryFn: () => leadBoardService.getBoard(token),
    enabled,
    staleTime: 0,
    refetchInterval: LEAD_BOARD_REFRESH_MS,
    // Aba em segundo plano não busca (economiza bateria); ao voltar busca na hora.
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
    retry: (count, error) => {
      const status = (error as { status?: number }).status
      return status !== 401 && status !== 403 && count < 2
    },
  })

  const invalidate = () => queryClient.invalidateQueries({ queryKey })

  const tracked = {
    onMutate: () => dispatch({ type: 'start' }),
    onSuccess: () => {
      dispatch({ type: 'success', at: Date.now() })
      return invalidate()
    },
    onError: (err: unknown) => {
      dispatch({ type: 'error', message: errorText(err) })
      // 409 / falha: traz o estado atual do servidor (rascunhos ficam no formulário).
      void invalidate()
    },
  }

  const registerEvent = useMutation({
    mutationFn: (input: RegisterLeadEventInput) => leadBoardService.registerEvent(token, input),
    ...tracked,
  })

  const patchLead = useMutation({
    mutationFn: ({ phone, payload }: { phone: string; payload: PatchLeadPayload }) =>
      leadBoardService.patchLead(token, phone, payload),
    ...tracked,
  })

  const importJson = useMutation({
    mutationFn: (jsonText: string) => leadBoardService.importJson(token, jsonText),
    ...tracked,
  })

  const dismissSaveError = useCallback(() => dispatch({ type: 'dismiss' }), [])

  return { query, registerEvent, patchLead, importJson, online, save, dismissSaveError }
}
