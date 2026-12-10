import { describe, expect, it } from 'vitest'
import type { LeadEvent, LeadItem } from '@/lib/leads/constants'
import {
  buildLeadChips,
  computeLeadCounters,
  eventAuthorName,
  filterLeads,
  formatRelativeTime,
  isLeadDone,
  leadMatchesSearch,
  priorityTone,
  toLocalInputValue,
} from './lead-board-filters'

function ev(partial: Partial<LeadEvent> = {}): LeadEvent {
  return {
    id: partial.id ?? Math.random().toString(36).slice(2),
    lead_phone: '5561999990000',
    actor_name: 'Maurício',
    actor_type: 'atendente',
    status: 'Atendido',
    occurred_at: '2026-12-01T13:00:00.000Z',
    note: null,
    created_at: '2026-12-01T13:00:00.000Z',
    ...partial,
  }
}

function lead(partial: Partial<LeadItem> = {}): LeadItem {
  return {
    phone: '5561999990000',
    nome: 'Fulano',
    prioridade: '1',
    pedido: 'Apartamento 2 quartos',
    texto_pronto: 'Oi, aqui é ______',
    ultima: null,
    ultima_at: null,
    oculto: false,
    origem: 'importado',
    conversation_id: null,
    eventos: [],
    ...partial,
  }
}

const LEADS: LeadItem[] = [
  lead({ phone: '5561900000001', nome: 'Ana Júlia', prioridade: '0' }),
  lead({ phone: '5561900000002', nome: 'Bruno', prioridade: '0', eventos: [ev({ actor_name: 'Carla' })] }),
  lead({ phone: '5561900000003', nome: 'Caio', prioridade: '1', pedido: 'Casa com piscina' }),
  lead({ phone: '5561900000004', nome: 'Dora', prioridade: '2', eventos: [ev({ actor_type: 'admin', actor_name: 'admin' })] }),
  lead({ phone: '5561900000005', nome: 'Escondido', prioridade: '0', oculto: true }),
  lead({ phone: '5561900000006', nome: 'Oculto atendido', prioridade: '3', oculto: true, eventos: [ev()] }),
]

describe('computeLeadCounters', () => {
  it('conta total, corretor sem atendimento, sem atendimento e atendidos, excluindo ocultos', () => {
    expect(computeLeadCounters(LEADS)).toEqual({
      total: 4,
      corretorSemAtendimento: 1,
      semAtendimento: 2,
      atendidos: 2,
    })
  })

  it('lista vazia zera tudo', () => {
    expect(computeLeadCounters([])).toEqual({ total: 0, corretorSemAtendimento: 0, semAtendimento: 0, atendidos: 0 })
  })
})

describe('buildLeadChips', () => {
  const config = { prioridades: { '0': 'Pediram corretor', '1': 'Quentes', '2': 'Mornos' } }

  it('segue a ordem do config e não mostra Ocultos para atendente', () => {
    expect(buildLeadChips(config, false).map((c) => c.id)).toEqual(['all', 'p:0', 'p:1', 'p:2', 'sem', 'com'])
    expect(buildLeadChips(config, false)[1].label).toBe('Pediram corretor')
  })

  it('inclui Ocultos para admin', () => {
    expect(buildLeadChips(config, true).at(-1)).toEqual({ id: 'ocultos', label: 'Ocultos' })
  })
})

describe('filterLeads', () => {
  const names = (list: LeadItem[]) => list.map((l) => l.nome)

  it('Todos não inclui ocultos', () => {
    expect(names(filterLeads(LEADS, 'all', '', 'Danilo'))).toEqual(['Ana Júlia', 'Bruno', 'Caio', 'Dora'])
  })

  it('Ocultos mostra só os ocultos', () => {
    expect(names(filterLeads(LEADS, 'ocultos', '', 'Danilo'))).toEqual(['Escondido', 'Oculto atendido'])
  })

  it('filtra por prioridade sem trazer ocultos', () => {
    expect(names(filterLeads(LEADS, 'p:0', '', 'Danilo'))).toEqual(['Ana Júlia', 'Bruno'])
  })

  it('Sem atendimento e Já atendidos', () => {
    expect(names(filterLeads(LEADS, 'sem', '', 'Danilo'))).toEqual(['Ana Júlia', 'Caio'])
    expect(names(filterLeads(LEADS, 'com', '', 'Danilo'))).toEqual(['Bruno', 'Dora'])
  })

  it('combina chip e busca', () => {
    expect(names(filterLeads(LEADS, 'ocultos', 'escond', 'Danilo'))).toEqual(['Escondido'])
    expect(names(filterLeads(LEADS, 'p:1', 'bruno', 'Danilo'))).toEqual([])
  })
})

describe('leadMatchesSearch', () => {
  const l = LEADS[0]

  it('ignora acentos e caixa no nome', () => {
    expect(leadMatchesSearch(l, 'ANA JULIA', 'Danilo')).toBe(true)
  })

  it('busca por telefone com ou sem máscara', () => {
    expect(leadMatchesSearch(l, '900000001', 'Danilo')).toBe(true)
    expect(leadMatchesSearch(l, '(61) 90000-0001', 'Danilo')).toBe(true)
    expect(leadMatchesSearch(l, '(61) 90000-0009', 'Danilo')).toBe(false)
  })

  it('busca no pedido', () => {
    expect(leadMatchesSearch(LEADS[2], 'piscina', 'Danilo')).toBe(true)
  })

  it('busca pelo autor do último registro (admin usa nome_admin)', () => {
    expect(leadMatchesSearch(LEADS[1], 'carla', 'Danilo')).toBe(true)
    expect(leadMatchesSearch(LEADS[3], 'danilo', 'Danilo')).toBe(true)
    expect(leadMatchesSearch(LEADS[0], 'carla', 'Danilo')).toBe(false)
  })

  it('busca vazia aceita tudo', () => {
    expect(leadMatchesSearch(l, '   ', 'Danilo')).toBe(true)
  })
})

describe('auxiliares', () => {
  it('eventAuthorName troca admin pelo nome configurado', () => {
    expect(eventAuthorName(ev({ actor_type: 'admin', actor_name: 'admin' }), 'Danilo')).toBe('Danilo')
    expect(eventAuthorName(ev({ actor_type: 'importado', actor_name: 'Zé' }), 'Danilo')).toBe('Zé')
  })

  it('isLeadDone olha só o último status', () => {
    expect(isLeadDone(lead({ eventos: [ev({ status: 'Vendido' })] }))).toBe(true)
    expect(isLeadDone(lead({ eventos: [ev({ status: 'Atendido' }), ev({ status: 'Sem interesse' })] }))).toBe(false)
    expect(isLeadDone(lead())).toBe(false)
  })

  it('priorityTone', () => {
    expect(priorityTone('0')).toBe('p0')
    expect(priorityTone('2')).toBe('p2')
    expect(priorityTone('3')).toBe('other')
    expect(priorityTone('x')).toBe('other')
  })

  it('toLocalInputValue usa o fuso local', () => {
    expect(toLocalInputValue(new Date(2026, 0, 5, 9, 7))).toBe('2026-01-05T09:07')
  })

  it('formatRelativeTime', () => {
    const now = new Date('2026-12-10T12:00:00Z').getTime()
    expect(formatRelativeTime('2026-12-10T11:59:40Z', now)).toBe('agora')
    expect(formatRelativeTime('2026-12-10T11:45:00Z', now)).toBe('há 15 min')
    expect(formatRelativeTime('2026-12-10T09:00:00Z', now)).toBe('há 3 h')
    expect(formatRelativeTime('2026-12-09T09:00:00Z', now)).toBe('há 1 dia')
    expect(formatRelativeTime('inválido', now)).toBe('')
  })
})
