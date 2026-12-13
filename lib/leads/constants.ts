/**
 * Painel de leads — constantes e tipos compartilhados (cliente + servidor).
 * Arquivo sem dependências de servidor: pode ser importado pela página.
 */

export const LEAD_STATUSES = [
  'Chamado, sem resposta',
  'Atendido',
  'Visita agendada',
  'Visitou',
  'Proposta',
  'Vendido',
  'Sem interesse',
  'Número errado',
] as const

export type LeadStatus = (typeof LEAD_STATUSES)[number]

/** Status que encerram o lead (card fica esmaecido). */
export const LEAD_DONE_STATUSES: readonly LeadStatus[] = ['Vendido', 'Sem interesse', 'Número errado']

export type LeadOrigin = 'importado' | 'inbox'
export type LeadActorType = 'admin' | 'atendente' | 'importado'

export const LEAD_BOARD_CONFIG_KEY = 'lead_board_config'

/** Placeholder do texto pronto trocado pelo nome de quem está usando (3+ "_"). */
export const LEAD_NAME_PLACEHOLDER = /_{3,}/g

/** Janela de conversas do inbox que entram automaticamente no painel. */
export const LEAD_INBOX_WINDOW_DAYS = 90

export interface LeadBoardConfig {
  /** Rótulo por código de prioridade (ordem das chaves = ordem dos chips). */
  prioridades: Record<string, string>
  titulo: string
  nota: string
  /** Prioridade dada às conversas do inbox sem handoff. */
  prioridade_inbox: string
  /** Nome exibido para o admin (topo do painel e texto pronto). */
  nome_admin: string
}

export const DEFAULT_LEAD_BOARD_CONFIG: LeadBoardConfig = {
  prioridades: {
    '0': 'Pediram corretor',
    '1': 'Quentes',
    '2': 'Mornos',
    '3': 'Frios',
  },
  titulo: 'Painel de leads',
  nota: '',
  prioridade_inbox: '2',
  nome_admin: 'Danilo',
}

export interface LeadEvent {
  id: string
  lead_phone: string
  actor_name: string
  actor_type: LeadActorType
  status: LeadStatus
  occurred_at: string
  note: string | null
  /** Próximo passo combinado no contato (opcional). null em eventos antigos/importados. */
  next_step?: string | null
  created_at: string
}

/** Limite do "próximo passo" (igual ao CHECK da migração 20261213000000_lead_history.sql). */
export const LEAD_NEXT_STEP_MAX = 500

/** Campos do lead que entram na trilha de alterações (lead_board_changes). */
export const LEAD_TRACKED_FIELDS = ['nome', 'prioridade', 'pedido', 'texto_pronto', 'oculto'] as const
export type LeadTrackedField = (typeof LEAD_TRACKED_FIELDS)[number]

/** Rótulo do campo no histórico do card. */
export const LEAD_FIELD_LABELS: Record<LeadTrackedField, string> = {
  nome: 'Nome',
  prioridade: 'Prioridade',
  pedido: 'Pedido',
  texto_pronto: 'Texto pronto',
  oculto: 'Oculto',
}

/** Uma linha da trilha de alterações (somente inclusão). Valores como texto ('true'/'false' para oculto). */
export interface LeadChange {
  id: string
  lead_phone: string
  campo: LeadTrackedField
  valor_anterior: string | null
  valor_novo: string | null
  actor_name: string
  actor_type: LeadActorType
  changed_at: string
}

export interface LeadItem {
  phone: string
  nome: string
  prioridade: string
  pedido: string
  /** Texto final do botão do WhatsApp ({nome} já preenchido; "______" é preenchido no navegador). */
  texto_pronto: string
  /** Modelo editável: texto personalizado salvo ou o padrão novo (com {nome}). */
  texto_modelo: string
  /** false = usa o padrão (texto vazio ou padrão antigo reconhecido). */
  texto_personalizado: boolean
  ultima: string | null
  ultima_at: string | null
  oculto: boolean
  origem: LeadOrigin
  /**
   * Versão da linha (updated_at) para controle otimista no PATCH. null = lead ainda sem
   * linha no lead_board (veio do inbox).
   */
  versao: string | null
  conversation_id: string | null
  /** Histórico, mais recente primeiro. */
  eventos: LeadEvent[]
  /**
   * Trilha de alterações dos campos (mais recente primeiro). Só o admin recebe; para o
   * atendente vem sempre [] (ele vê o histórico de contatos como antes).
   */
  alteracoes: LeadChange[]
}

export interface LeadViewer {
  kind: 'admin' | 'atendente'
  name: string
  canEdit: boolean
}

export interface LeadBoardResponse {
  viewer: LeadViewer
  config: LeadBoardConfig
  leads: LeadItem[]
  generated_at: string
  /**
   * Aditivo: o contrato do texto padrão da Pandora está ativo (texto vazio/padrão antigo/Pandora
   * preenchido → padrão dinâmico com o primeiro nome atual). Ver docs/painel-leads.md.
   */
  padraoPandora: true
}

export interface LeadImportResult {
  criados: number
  atualizados: number
  eventos_novos: number
  ignorados: number
  erros: Array<{ linha: number; erro: string }>
}

/** Substitui o placeholder "______" pelo nome do usuário (se houver nome). */
export function fillLeadText(text: string, userName: string): string {
  const name = userName.trim()
  return name ? text.replace(LEAD_NAME_PLACEHOLDER, name) : text
}

/** +55 (61) 99999-0000 */
export function formatLeadPhone(phone: string): string {
  const p = phone.replace(/\D/g, '')
  if (p.length < 10) return phone
  return `+${p.slice(0, 2)} (${p.slice(2, 4)}) ${p.slice(4, -4)}-${p.slice(-4)}`
}

export function isLeadStatus(value: unknown): value is LeadStatus {
  return typeof value === 'string' && (LEAD_STATUSES as readonly string[]).includes(value)
}
