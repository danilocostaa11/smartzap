'use client'

/**
 * Controller do painel de leads: React Query (atualiza a cada 30 s) + mutações.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { leadBoardService, type PatchLeadPayload, type RegisterLeadEventInput } from '@/services/leadBoardService'

export const LEAD_BOARD_REFRESH_MS = 30_000

export function useLeadBoard(token: string | null, enabled = true) {
  const queryClient = useQueryClient()
  const queryKey = ['lead-board', token ?? 'session']

  const query = useQuery({
    queryKey,
    queryFn: () => leadBoardService.getBoard(token),
    enabled,
    refetchInterval: LEAD_BOARD_REFRESH_MS,
    refetchOnWindowFocus: true,
    retry: (count, error) => {
      const status = (error as { status?: number }).status
      return status !== 401 && status !== 403 && count < 2
    },
  })

  const invalidate = () => queryClient.invalidateQueries({ queryKey })

  const registerEvent = useMutation({
    mutationFn: (input: RegisterLeadEventInput) => leadBoardService.registerEvent(token, input),
    onSuccess: invalidate,
  })

  const patchLead = useMutation({
    mutationFn: ({ phone, payload }: { phone: string; payload: PatchLeadPayload }) =>
      leadBoardService.patchLead(phone, payload),
    onSuccess: invalidate,
  })

  const importJson = useMutation({
    mutationFn: (jsonText: string) => leadBoardService.importJson(jsonText),
    onSuccess: invalidate,
  })

  return { query, registerEvent, patchLead, importJson }
}
