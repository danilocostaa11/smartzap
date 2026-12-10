'use client'

/**
 * /atendimento/leads — painel de leads (mobile-first).
 * Com ?token= é um atendente (link); sem token é o admin pela sessão (cookie).
 */
import { useAttendant } from '@/components/attendant/AttendantProvider'
import { LeadBoardInvalidLink, LeadBoardLoading, LeadBoardView } from '@/components/attendant/leads/LeadBoardView'
import { useLeadBoard } from '@/hooks/useLeadBoard'

export default function LeadBoardPage() {
  const { isReady, isValidating, isAuthenticated, token } = useAttendant()
  const viaToken = Boolean(token)
  const tokenChecked = isReady && !isValidating
  const board = useLeadBoard(token, viaToken ? tokenChecked && isAuthenticated : true)

  if (viaToken && !tokenChecked) return <LeadBoardLoading />
  if (viaToken && !isAuthenticated) return <LeadBoardInvalidLink />
  return <LeadBoardView board={board} viaToken={viaToken} />
}
