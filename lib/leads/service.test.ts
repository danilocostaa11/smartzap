// @vitest-environment node
/**
 * Regras do painel de leads: importação (formato do gerador, idempotência,
 * contagens, telefone normalizado) e montagem da lista (board + inbox, dono, ocultos).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInMemoryLeadRepo } from '@/tests/helpers/in-memory-lead-repo'
import { buildLeadList } from './board'
import { DEFAULT_LEAD_BOARD_CONFIG, fillLeadText, formatLeadPhone } from './constants'
import { normalizeLeadPhone, phoneStorageVariants } from './phone'
import { parseLeadBoardConfig } from './repo'
import { getBoard, importLeads, mapImportedStatus, registerEvent } from './service'

const OWNER = '5561988880000'
const recent = (h = 1) => new Date(Date.now() - h * 3600_000).toISOString()

/** JSON no formato do gerador (gerar_painel.py), dados fictícios */
const generatorJson = () => ({
  projeto: 'Projeto Teste',
  titulo: 'Leads — Projeto Teste',
  atualizado: '09/12/2026 18:00',
  prioridades: { '0': 'Pediram corretor', '1': 'Quentes', '2': 'Mornos', '3': 'Frios' },
  nota: 'Nota de teste',
  leads: [
    {
      prioridade: '0',
      lead: 'Ana Teste',
      telefone: '5561999990001',
      pedido: 'Quer visitar',
      ultima: '08/12',
      texto: 'Olá Ana, aqui é ______!',
      atendimento: { corretor: 'Corretora Teste', status: 'Atendido – quente', data: '2026-12-08', obs: 'Visita sábado' },
    },
    { prioridade: '1', lead: 'Bruno Teste', telefone: '+55 (61) 9999-0002', pedido: 'Preço', ultima: '07/12', texto: 'Oi ______' },
    {
      prioridade: '2',
      lead: 'Carla Teste',
      telefone: '61999990003',
      pedido: '',
      ultima: '',
      texto: '',
      atendimento: { corretor: 'Gestor Teste', status: 'Proposta / negociação', data: '2026-12-01', obs: '' },
    },
    { prioridade: '3', lead: 'Inválido', telefone: '123', pedido: '', ultima: '', texto: '' },
    { prioridade: '3', lead: 'Status estranho', telefone: '5561999990005', pedido: '', ultima: '', texto: '', atendimento: { corretor: 'X', status: 'Talvez', data: '', obs: '' } },
    { prioridade: '1', lead: 'Dono', telefone: OWNER, pedido: '', ultima: '', texto: '' },
    { prioridade: '1', lead: 'Sem atendimento preenchido', telefone: '5561999990006', pedido: '', ultima: '', texto: '', atendimento: { corretor: '', status: '', data: '', obs: '' } },
  ],
})

beforeEach(() => {
  vi.stubEnv('HANDOFF_ALERT_ENABLED', 'true')
  vi.stubEnv('HANDOFF_ALERT_WHATSAPP_TO', OWNER)
})
afterEach(() => vi.unstubAllEnvs())

describe('normalização de telefone', () => {
  it('só dígitos com 55, nono dígito inserido, sem DDI assume 55', () => {
    expect(normalizeLeadPhone('+55 (61) 99999-0001')).toBe('5561999990001')
    expect(normalizeLeadPhone('61999990001')).toBe('5561999990001')
    expect(normalizeLeadPhone('556199990002')).toBe('5561999990002') // sem o 9 → canônico
    expect(normalizeLeadPhone('556133330000')).toBe('556133330000') // fixo fica com 12
    expect(normalizeLeadPhone('123')).toBeNull()
    expect(normalizeLeadPhone('0014155550000')).toBeNull() // não-BR (13 dígitos sem 55)
    expect(normalizeLeadPhone(null)).toBeNull()
  })
  it('variantes de armazenamento do inbox', () => {
    expect(phoneStorageVariants('5561999990001')).toEqual(
      expect.arrayContaining(['5561999990001', '+5561999990001', '556199990001', '+556199990001'])
    )
  })
  it('formatação e texto pronto', () => {
    expect(formatLeadPhone('5561999990001')).toBe('+55 (61) 99999-0001')
    expect(fillLeadText('Aqui é ______, tudo bem? ___', 'Danilo')).toBe('Aqui é Danilo, tudo bem? Danilo')
    expect(fillLeadText('Aqui é ______', '  ')).toBe('Aqui é ______')
  })
})

describe('importação (formato do gerador)', () => {
  it('upsert por telefone normalizado, eventos importados e contagens', async () => {
    const repo = createInMemoryLeadRepo()
    const r = await importLeads(repo, generatorJson())

    expect(r.criados).toBe(5) // ana, bruno, carla, status estranho, sem atendimento
    expect(r.atualizados).toBe(0)
    expect(r.eventos_novos).toBe(2)
    expect(r.ignorados).toBe(1) // número do dono
    expect(r.erros).toEqual([
      { linha: 4, erro: 'Telefone inválido' },
      { linha: 5, erro: 'Status de atendimento desconhecido: Talvez' },
    ])

    expect([...repo.state.rows.keys()].sort()).toEqual(
      ['5561999990001', '5561999990002', '5561999990003', '5561999990005', '5561999990006'].sort()
    )
    expect(repo.state.rows.get('5561999990001')).toMatchObject({
      nome: 'Ana Teste',
      prioridade: '0',
      pedido: 'Quer visitar',
      texto_pronto: '', // padrão antigo do gerador ("aqui é ______") → segue o padrão novo
      ultima: '08/12',
      origem: 'importado',
      oculto: false,
    })
    const ana = repo.state.events.find((e) => e.lead_phone === '5561999990001')!
    expect(ana).toMatchObject({ actor_name: 'Corretora Teste', actor_type: 'importado', status: 'Atendido', attendant_token_id: null })
    expect(ana.note).toBe('[Atendido – quente] Visita sábado')
    expect(ana.occurred_at).toBe('2026-12-08T15:00:00.000Z') // 12h em Brasília
    expect(ana.import_hash).toMatch(/^[a-f0-9]{64}$/)
    const carla = repo.state.events.find((e) => e.lead_phone === '5561999990003')!
    expect(carla.status).toBe('Proposta')

    // Configuração atualizada a partir do arquivo
    expect(repo.state.config.titulo).toBe('Leads — Projeto Teste')
    expect(repo.state.config.nota).toBe('Nota de teste')
    expect(repo.state.config.prioridades).toEqual({ '0': 'Pediram corretor', '1': 'Quentes', '2': 'Mornos', '3': 'Frios' })
  })

  it('reimportar é idempotente: não duplica eventos e conta atualizados', async () => {
    const repo = createInMemoryLeadRepo()
    await importLeads(repo, generatorJson())
    const again = await importLeads(repo, generatorJson())
    expect(again.criados).toBe(0)
    expect(again.atualizados).toBe(5)
    expect(again.eventos_novos).toBe(0)
    expect(again.ignorados).toBe(1 + 2) // dono + 2 eventos já existentes
    expect(repo.state.events).toHaveLength(2)
  })

  it('atendimento alterado no arquivo vira evento NOVO (histórico só cresce)', async () => {
    const repo = createInMemoryLeadRepo()
    await importLeads(repo, generatorJson())
    const json = generatorJson()
    json.leads[0].atendimento = { corretor: 'Corretora Teste', status: 'Visitou', data: '2026-12-09', obs: '' }
    const r = await importLeads(repo, json)
    expect(r.eventos_novos).toBe(1)
    expect(repo.state.events.filter((e) => e.lead_phone === '5561999990001')).toHaveLength(2)
  })

  it('reimportar preserva oculto e origem definidos no painel', async () => {
    const repo = createInMemoryLeadRepo()
    await importLeads(repo, generatorJson())
    repo.state.rows.set('5561999990002', { ...repo.state.rows.get('5561999990002')!, oculto: true })
    await importLeads(repo, generatorJson())
    expect(repo.state.rows.get('5561999990002')!.oculto).toBe(true)
  })

  it('importação mista (novos + existentes) grava em lotes homogêneos e preserva oculto', async () => {
    const repo = createInMemoryLeadRepo()
    await importLeads(repo, { leads: [{ telefone: '5561999990001', lead: 'Antigo' }] })
    repo.state.rows.set('5561999990001', { ...repo.state.rows.get('5561999990001')!, oculto: true })
    const spy = vi.spyOn(repo, 'upsertBoardRows')
    const r = await importLeads(repo, {
      leads: [
        { telefone: '5561999990001', lead: 'Antigo atualizado' },
        { telefone: '5561999990002', lead: 'Novo' },
      ],
    })
    expect(r).toMatchObject({ criados: 1, atualizados: 1 })
    expect(spy).toHaveBeenCalledTimes(2)
    for (const [batch] of spy.mock.calls) {
      const keys = new Set(batch.map((row) => Object.keys(row).sort().join(',')))
      expect(keys.size).toBe(1)
    }
    const updateBatch = spy.mock.calls.find(([b]) => b[0].phone === '5561999990001')![0]
    expect(updateBatch[0]).not.toHaveProperty('oculto')
    expect(updateBatch[0]).not.toHaveProperty('origem')
    expect(repo.state.rows.get('5561999990001')).toMatchObject({ nome: 'Antigo atualizado', oculto: true })
  })

  it('telefone repetido no arquivo: mantém o primeiro e reporta a linha', async () => {
    const repo = createInMemoryLeadRepo()
    const r = await importLeads(repo, {
      leads: [
        { telefone: '5561999990001', lead: 'Primeiro' },
        { telefone: '+55 61 99999-0001', lead: 'Segundo' },
      ],
    })
    expect(r.criados).toBe(1)
    expect(r.erros).toHaveLength(1)
    expect(r.erros[0].linha).toBe(2)
    expect(repo.state.rows.get('5561999990001')!.nome).toBe('Primeiro')
  })

  it('formato inválido é rejeitado', async () => {
    const repo = createInMemoryLeadRepo()
    await expect(importLeads(repo, { titulo: 'x' })).rejects.toThrow(/leads/)
  })

  it('mapeia status antigos do gerador', () => {
    expect(mapImportedStatus('Atendido – morno')).toEqual({ status: 'Atendido', detail: 'Atendido – morno' })
    expect(mapImportedStatus('Proposta / negociação')?.status).toBe('Proposta')
    expect(mapImportedStatus('Vendido')).toEqual({ status: 'Vendido', detail: null })
    expect(mapImportedStatus('número errado')?.status).toBe('Número errado')
    expect(mapImportedStatus('???')).toBeNull()
  })
})

describe('lista do painel (board + inbox)', () => {
  const conversations = [
    { id: 'c1', phone: '+5561999990001', handoff_summary: null, last_message_preview: 'Oi', last_message_at: recent(1), contact_name: 'Ana Contato' },
    { id: 'c2', phone: '+556199990010', handoff_summary: 'Quer falar com corretor sobre 2 quartos', last_message_preview: 'Pode me ligar?', last_message_at: recent(2), contact_name: 'Davi Teste' },
    { id: 'c2-old', phone: '5561999990010', handoff_summary: null, last_message_preview: 'antiga', last_message_at: recent(48), contact_name: 'Davi Teste' },
    { id: 'c3', phone: '+5561999990011', handoff_summary: null, last_message_preview: 'Qual o preço?', last_message_at: recent(3), contact_name: null },
    { id: 'c-owner', phone: '+556188880000', handoff_summary: null, last_message_preview: 'teste', last_message_at: recent(1), contact_name: 'Dono' },
  ]
  const rows = [
    { phone: '5561999990001', nome: 'Ana', prioridade: '1', pedido: 'p', texto_pronto: 't', ultima: null, oculto: false, conversation_id: null, origem: 'importado' as const },
    { phone: '5561999990002', nome: 'Oculto', prioridade: '2', pedido: '', texto_pronto: '', ultima: null, oculto: true, conversation_id: null, origem: 'importado' as const },
  ]

  it('une board e inbox; handoff → prioridade 0 com pedido = resumo; sem handoff → padrão', () => {
    const leads = buildLeadList({ rows, conversations, events: [], config: DEFAULT_LEAD_BOARD_CONFIG, ownerPhone: OWNER, includeHidden: false })
    const byPhone = Object.fromEntries(leads.map((l) => [l.phone, l]))
    expect(Object.keys(byPhone).sort()).toEqual(['5561999990001', '5561999990010', '5561999990011'])
    // board tem precedência, mas usa a conversa para conversation_id/última
    expect(byPhone['5561999990001']).toMatchObject({ origem: 'importado', prioridade: '1', conversation_id: 'c1', ultima: 'Oi' })
    // telefone sem nono dígito no inbox é canonizado; usa a conversa mais recente
    expect(byPhone['5561999990010']).toMatchObject({ origem: 'inbox', prioridade: '0', pedido: 'Quer falar com corretor sobre 2 quartos', conversation_id: 'c2', nome: 'Davi Teste' })
    expect(byPhone['5561999990010'].texto_pronto).toMatch(/^Olá Davi, \nSou a Pandora/)
    expect(byPhone['5561999990011']).toMatchObject({ origem: 'inbox', prioridade: DEFAULT_LEAD_BOARD_CONFIG.prioridade_inbox, pedido: '' })
    // ordenação por prioridade
    expect(leads[0].prioridade).toBe('0')
  })

  it('exclui o número do dono mesmo com formato diferente e mesmo que esteja no board', () => {
    const leads = buildLeadList({
      rows: [...rows, { ...rows[0], phone: OWNER, nome: 'Dono no board' }],
      conversations,
      events: [],
      config: DEFAULT_LEAD_BOARD_CONFIG,
      ownerPhone: '+55 (61) 8888-0000',
      includeHidden: true,
    })
    expect(leads.map((l) => l.phone)).not.toContain(OWNER)
  })

  it('ocultos só para admin', () => {
    const attendant = buildLeadList({ rows, conversations, events: [], config: DEFAULT_LEAD_BOARD_CONFIG, ownerPhone: OWNER, includeHidden: false })
    const admin = buildLeadList({ rows, conversations, events: [], config: DEFAULT_LEAD_BOARD_CONFIG, ownerPhone: OWNER, includeHidden: true })
    expect(attendant.find((l) => l.phone === '5561999990002')).toBeUndefined()
    expect(admin.find((l) => l.phone === '5561999990002')?.oculto).toBe(true)
  })

  it('histórico por lead, mais recente primeiro', async () => {
    const repo = createInMemoryLeadRepo({ rows, conversations })
    const actor = { kind: 'attendant' as const, id: 'a1', name: 'Corretora Teste', permissions: { canView: true, canReply: false, canHandoff: false, leadsOnly: true } }
    await registerEvent(repo, actor, { lead_phone: '5561999990001', status: 'Chamado, sem resposta', occurred_at: recent(5) })
    await registerEvent(repo, actor, { lead_phone: '5561999990001', status: 'Atendido', occurred_at: recent(1) })
    const board = await getBoard(repo, actor)
    const ana = board.leads.find((l) => l.phone === '5561999990001')!
    expect(ana.eventos.map((e) => e.status)).toEqual(['Atendido', 'Chamado, sem resposta'])
    expect(board.viewer).toEqual({ kind: 'atendente', name: 'Corretora Teste', canEdit: false })
    expect(board.leads.find((l) => l.phone === '5561999990002')).toBeUndefined()
  })

  it('configuração: padrão quando ausente/inválida, merge parcial', () => {
    expect(parseLeadBoardConfig(null)).toEqual(DEFAULT_LEAD_BOARD_CONFIG)
    expect(parseLeadBoardConfig('{lixo')).toEqual(DEFAULT_LEAD_BOARD_CONFIG)
    const c = parseLeadBoardConfig(JSON.stringify({ prioridades: { A: 'Alta', B: 2 }, titulo: 'T' }))
    expect(c.prioridades).toEqual({ A: 'Alta' })
    expect(c.titulo).toBe('T')
    expect(c.nome_admin).toBe(DEFAULT_LEAD_BOARD_CONFIG.nome_admin)
  })
})
