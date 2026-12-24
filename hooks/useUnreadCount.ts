/**
 * T069: Lightweight hook for unread conversations count
 * Used by sidebar to display unread badge without loading full conversation data
 *
 * Busca pela API autenticada `/api/inbox/unread-count` (antes lia
 * `inbox_conversations` direto do navegador com a chave publicável, o que
 * dependia da policy anônima aberta — removida por segurança).
 *
 * Atualização: polling curto (aba visível) + invalidação pelo
 * CentralizedRealtimeProvider quando o realtime ainda entrega eventos.
 */

import { useQuery } from '@tanstack/react-query'
import { fetchUnreadCount, LIVE_REFRESH_MS } from '@/lib/live-refresh'

const UNREAD_COUNT_KEY = ['inbox-unread-count']

/**
 * Lightweight hook that returns total count of unread conversations.
 */
export function useUnreadCount() {
  const query = useQuery({
    queryKey: UNREAD_COUNT_KEY,
    queryFn: () => fetchUnreadCount(),
    staleTime: 5_000,
    refetchInterval: LIVE_REFRESH_MS.unreadCount,
    refetchOnWindowFocus: true,
  })

  return {
    count: query.data ?? 0,
    isLoading: query.isLoading,
  }
}
