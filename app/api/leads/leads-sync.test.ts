// @vitest-environment node
/**
 * Painel de leads "como planilha online": persistência, duas sessões, conflito de edição
 * (409 sem sobrescrever), eventos simultâneos e contrato do texto na importação.
 * Dados fictícios; repo em memória.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => ({
  mocks: {
    validateSession: vi.fn(),
    repo: { current: null as unknown },
  },
}))

vi.mock('@/lib/user-auth', () => ({ validateSession: mocks.validateSession }))
vi.mock('@/lib/supabase', async () => {
  const { createTokenDb } = await import('@/tests/helpers/attendant-token-fixtures')
  return { getSupabaseAdmin: () => createTokenDb(), supabase: createTokenDb() }
})
vi.mock('@/lib/leads/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/leads/repo')>()
  return { ...actual, getLeadRepo: () => mocks.repo.current }
})

import { T, makeRequest } from '@/tests/helpers/attendant-token-fixtures'
import { createInMemoryLeadRepo, type InMemoryLeadRepo } from '@/tests/helpers/in-memory-lead-repo'
import type { LeadItem } from '@/lib/leads/constants'
import { DEFAULT_LEAD_TEXT } from '@/lib/leads/message'
import type { LeadBoardRow } from '@/lib/leads/repo'
import { GET as getBoard } from './board/route'
import { PATCH as patchBoard } from './board/[phone]/route'
import { POST as postEvent } from './events/route'
import { POST as postImport } from './import/route'

const LEAD_A = '5561999990101'
const LEAD_OLD = '5561999990102'
const LEAD_CUSTOM = '5561999990103'
const INBOX_PHONE = '5561999990104'
const NEW_FIRST_LINE_RE = /^Olá [^\n]+,\nSou a Pandora/

const row = (phone: string, extra: Partial<LeadBoardRow> = {}): LeadBoardRow => ({
  phone,
  nome: 'Fulana Teste',
  prioridade: '1',
  pedido: 'Quer 2 quartos',
  texto_pronto: '',
  ultima: null,
  oculto: false,
  conversation_id: null,
  origem: 'importado',
  ...extra,
})

let repo: InMemoryLeadRepo
const params = (phone: string) => ({ params: Promise.resolve({ phone }) })

/** Sessão = quem faz a requisição: admin (cookie) ou atendente (token). */
const ADMIN = undefined
const ATTENDANT = T.leadsOnly

async function boardAs(token: string | undefined): Promise<{ leads: LeadItem[]; padraoPandora?: boolean }> {
  const res = await getBoard(makeRequest('/api/leads/board', { token }))
  expect(res.status).toBe(200)
  return res.json()
}
const leadOf = (board: { leads: LeadItem[] }, phone: string) => board.leads.find((l) => l.phone === phone)!

const patch = (phone: string, body: Record<string, unknown>, token?: string) =>
  patchBoard(makeRequest(`/api/leads/board/${phone}`, { method: 'PATCH', body, token }), params(phone))
const event = (body: Record<string, unknown>, token?: string) =>
  postEvent(makeRequest('/api/leads/events', { method: 'POST', body, token }))

beforeEach(() => {
  mocks.validateSession.mockReset()
  // Cookie de admin válido no "aparelho"; requisição com token continua sendo do atendente.
  mocks.validateSession.mockResolvedValue(true)
  repo = createInMemoryLeadRepo({
    rows: [
      row(LEAD_A),
      row(LEAD_OLD, {
        nome: 'joão da silva',
        texto_pronto: 'Olá, João! Aqui é ______, tudo bem? Vi sua conversa com a gente pelo WhatsApp e queria te ajudar pessoalmente. Posso te ligar?',
      }),
      // Texto personalizado gravado À MÃO no painel (updated_by = admin).
      row(LEAD_CUSTOM, { nome: 'Bia', texto_pronto: 'Oi {nome}, tudo certo? Sou ______.', updated_by: 'admin' }),
    ],
    conversations: [
      {
        id: 'c-inbox',
        phone: `+${INBOX_PHONE}`,
        handoff_summary: null,
        last_message_preview: 'Oi',
        last_message_at: new Date(Date.now() - 3600_000).toISOString(),
        contact_name: '+55 61 99999-0104',
      },
    ],
  })
  mocks.repo.current = repo
  vi.stubEnv('HANDOFF_ALERT_ENABLED', 'false')
})

afterEach(() => vi.unstubAllEnvs())

describe('persistência', () => {
  it('PATCH e evento são gravados e voltam no GET seguinte', async () => {
    const before = leadOf(await boardAs(ADMIN), LEAD_A)
    const p = await patch(LEAD_A, { pedido: 'Agora quer 3 quartos', versao: before.versao })
    expect(p.status).toBe(200)
    const e = await event({ lead_phone: LEAD_A, status: 'Atendido', note: 'Ligou de volta' }, ATTENDANT)
    expect(e.status).toBe(201)

    expect(repo.state.rows.get(LEAD_A)?.pedido).toBe('Agora quer 3 quartos')
    const after = leadOf(await boardAs(ADMIN), LEAD_A)
    expect(after.pedido).toBe('Agora quer 3 quartos')
    expect(after.versao).not.toBe(before.versao)
    expect(after.eventos[0]).toMatchObject({ status: 'Atendido', note: 'Ligou de volta', actor_name: 'Corretora Teste' })
  })
})

describe('duas sessões', () => {
  it('alteração da sessão A (admin) aparece no GET da sessão B (atendente) e vice-versa', async () => {
    const v = leadOf(await boardAs(ADMIN), LEAD_A).versao
    expect((await patch(LEAD_A, { prioridade: '0', versao: v })).status).toBe(200)
    expect(leadOf(await boardAs(ATTENDANT), LEAD_A).prioridade).toBe('0')

    expect((await event({ lead_phone: LEAD_A, status: 'Visita agendada' }, ATTENDANT)).status).toBe(201)
    expect(leadOf(await boardAs(ADMIN), LEAD_A).eventos.map((ev) => ev.status)).toEqual(['Visita agendada'])
  })

  it('edição com versão antiga → 409 com o estado atual, sem sobrescrever', async () => {
    // Duas sessões admin abrem a edição com a mesma versão.
    const v = leadOf(await boardAs(ADMIN), LEAD_A).versao
    const first = await patch(LEAD_A, { pedido: 'Valor da sessão A', versao: v })
    expect(first.status).toBe(200)

    const second = await patch(LEAD_A, { pedido: 'Valor da sessão B', versao: v })
    expect(second.status).toBe(409)
    const body = await second.json()
    expect(body.code).toBe('conflict')
    expect(body.error).toMatch(/alterado por outra pessoa/)
    expect(body.current).toMatchObject({ phone: LEAD_A, pedido: 'Valor da sessão A' })
    expect(repo.state.rows.get(LEAD_A)?.pedido).toBe('Valor da sessão A')

    // Salvar de novo com a versão atual (decisão consciente) grava.
    const retry = await patch(LEAD_A, { pedido: 'Valor da sessão B', versao: body.current.versao })
    expect(retry.status).toBe(200)
    expect(repo.state.rows.get(LEAD_A)?.pedido).toBe('Valor da sessão B')
  })

  it('lead do inbox: duas sessões criam a linha ao mesmo tempo → uma grava, a outra recebe 409', async () => {
    expect(leadOf(await boardAs(ADMIN), INBOX_PHONE).versao).toBeNull()
    const [a, b] = await Promise.all([
      patch(INBOX_PHONE, { prioridade: '0', versao: null }),
      patch(INBOX_PHONE, { prioridade: '3', versao: null }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const saved = repo.state.rows.get(INBOX_PHONE)!
    expect(saved).toMatchObject({ origem: 'inbox', conversation_id: 'c-inbox', texto_pronto: '' })
    expect(['0', '3']).toContain(saved.prioridade)
  })

  it('dois eventos simultâneos (duas sessões) persistem os dois', async () => {
    const [a, b] = await Promise.all([
      event({ lead_phone: LEAD_A, status: 'Chamado, sem resposta', note: 'sessão A' }, ATTENDANT),
      event({ lead_phone: LEAD_A, status: 'Atendido', note: 'sessão B' }, ADMIN),
    ])
    expect(a.status).toBe(201)
    expect(b.status).toBe(201)
    const notes = leadOf(await boardAs(ATTENDANT), LEAD_A).eventos.map((ev) => ev.note).sort()
    expect(notes).toEqual(['sessão A', 'sessão B'])
  })

  it('atendente continua sem poder editar (403), mesmo enviando versão', async () => {
    const v = leadOf(await boardAs(ATTENDANT), LEAD_A).versao
    const res = await patch(LEAD_A, { pedido: 'x', versao: v }, ATTENDANT)
    expect(res.status).toBe(403)
    expect(repo.state.rows.get(LEAD_A)?.pedido).toBe('Quer 2 quartos')
  })

  it('PATCH só com versao (sem campo) → 400', async () => {
    const res = await patch(LEAD_A, { versao: 'x' })
    expect(res.status).toBe(400)
  })
})

describe('mensagem padrão no board', () => {
  it('padrão antigo salvo é trocado pelo novo com o primeiro nome; personalizado é preservado', async () => {
    const board = await boardAs(ATTENDANT)
    const old = leadOf(board, LEAD_OLD)
    expect(old.texto_pronto).toBe(DEFAULT_LEAD_TEXT.replace('{nome}', 'João'))
    expect(old.texto_personalizado).toBe(false)
    expect(leadOf(board, LEAD_A).texto_pronto).toMatch(/^Olá Fulana,\nSou a Pandora/)
    const custom = leadOf(board, LEAD_CUSTOM)
    expect(custom.texto_pronto).toBe('Oi Bia, tudo certo? Sou ______.')
    expect(custom.texto_personalizado).toBe(true)
    // Lead do inbox cujo "nome" é um telefone → "Olá,"
    expect(leadOf(board, INBOX_PHONE).texto_pronto.split('\n')[0]).toBe('Olá,')
  })

  it('contato do inbox com nome genérico "Lead Terranoá" → "Olá," (nome do card não muda)', async () => {
    repo.state.conversations[0].contact_name = 'Lead Terranoá'
    const lead = leadOf(await boardAs(ATTENDANT), INBOX_PHONE)
    expect(lead.texto_pronto).toBe(DEFAULT_LEAD_TEXT.replace(' {nome}', ''))
    expect(lead.nome).toBe('Lead Terranoá')
  })
})

describe('GET /api/leads/board: campo aditivo padraoPandora', () => {
  it.each([
    ['admin', ADMIN],
    ['atendente', ATTENDANT],
  ])('%s recebe padraoPandora: true sem perder os campos existentes', async (_label, token) => {
    const body = (await boardAs(token)) as unknown as Record<string, unknown>
    expect(body.padraoPandora).toBe(true)
    expect(Object.keys(body)).toEqual(expect.arrayContaining(['viewer', 'config', 'leads', 'generated_at', 'padraoPandora']))
  })
})

describe('importação sem texto (adendo)', () => {
  const PANDORA_FILLED = (first: string) => DEFAULT_LEAD_TEXT.replace(' {nome}', first ? ` ${first}` : '')
  const importJson = (leads: unknown[]) =>
    postImport(makeRequest('/api/leads/import', { method: 'POST', rawBody: JSON.stringify({ leads }) }))
  const P1 = '5561999990301' // personalizado (manual)
  const P2 = '5561999990302' // texto próprio do importador anterior (NÃO é personalizado — adendo 2)
  const P3 = '5561999990303' // vazio
  const P4 = '5561999990304' // padrão antigo
  const P5 = '5561999990305' // Pandora preenchido com nome antigo
  const P6 = '5561999990306' // Pandora "Olá," com espaços no fim
  const P7 = '5561999990307' // novo

  beforeEach(() => {
    for (const r of [
      row(P1, { nome: 'Lia Teste', texto_pronto: 'Texto manual {nome}', updated_by: 'admin' }),
      row(P2, { nome: 'Rui Teste', texto_pronto: 'Texto do importador antigo', updated_by: 'admin (importação)' }),
      row(P3, { nome: 'Ida Teste', texto_pronto: '', updated_by: 'admin (importação)' }),
      row(P4, { nome: 'Ugo Teste', texto_pronto: 'Olá Ugo, aqui é ______!', updated_by: 'admin (importação)' }),
      row(P5, { nome: 'Maria Teste', texto_pronto: PANDORA_FILLED('Maria'), updated_by: 'admin (importação)' }),
      row(P6, { nome: '', texto_pronto: `Olá, \n${DEFAULT_LEAD_TEXT.split('\n')[1]}  \n`, updated_by: 'admin (importação)' }),
    ]) {
      repo.state.rows.set(r.phone, { ...r, updated_at: '2026-12-01T12:00:00.000Z' })
    }
  })

  it.each([
    ['texto omitido', undefined],
    ['texto vazio', ''],
  ])('%s: manual preservado; importado/vazio/antigo/Pandora → dinâmico; novo → dinâmico', async (_label, texto) => {
    const item = (telefone: string, lead: string) => ({
      prioridade: '1',
      lead,
      telefone,
      pedido: 'p',
      ultima: '',
      ...(texto === undefined ? {} : { texto }),
    })
    const res = await importJson([
      item(P1, 'Lia Teste'),
      item(P2, 'Rui Teste'),
      item(P3, 'Ida Teste'),
      item(P4, 'Ugo Teste'),
      item(P5, 'Joana Teste'), // nome mudou
      item(P6, 'Caio Teste'),
      item(P7, 'Nina Teste'),
    ])
    expect(res.status).toBe(200)

    // Manual: nada sobrescrito nem limpo
    expect(repo.state.rows.get(P1)!.texto_pronto).toBe('Texto manual {nome}')
    // Texto de importação / vazio / padrão antigo / Pandora preenchido → '' (dinâmico)
    for (const p of [P2, P3, P4, P5, P6, P7]) expect(repo.state.rows.get(p)!.texto_pronto).toBe('')

    const board = await boardAs(ATTENDANT)
    expect(leadOf(board, P1).texto_pronto).toBe('Texto manual Lia')
    expect(leadOf(board, P1).texto_personalizado).toBe(true)
    expect(leadOf(board, P2).texto_pronto).toBe(PANDORA_FILLED('Rui'))
    expect(leadOf(board, P3).texto_pronto).toBe(PANDORA_FILLED('Ida'))
    expect(leadOf(board, P4).texto_pronto).toBe(PANDORA_FILLED('Ugo'))
    expect(leadOf(board, P5).texto_pronto).toBe(PANDORA_FILLED('Joana')) // nome ATUAL
    expect(leadOf(board, P6).texto_pronto).toBe(PANDORA_FILLED('Caio'))
    expect(leadOf(board, P7).texto_pronto).toBe(PANDORA_FILLED('Nina'))
    for (const p of [P2, P3, P4, P5, P6, P7]) expect(leadOf(board, p).texto_personalizado).toBe(false)
  })

  it('exibição sem import: Pandora salvo com nome antigo mostra o nome atual', async () => {
    repo.state.rows.set(P5, { ...repo.state.rows.get(P5)!, nome: 'Bruna Nova' })
    expect(leadOf(await boardAs(ADMIN), P5).texto_pronto).toBe(PANDORA_FILLED('Bruna'))
  })
})

describe('importação: contrato do texto e edições manuais', () => {
  const importJson = (leads: unknown[]) =>
    postImport(makeRequest('/api/leads/import', { method: 'POST', rawBody: JSON.stringify({ leads }) }))

  it('texto do arquivo é ignorado (vazio, ausente, {nome} ou livre) → padrão Pandora', async () => {
    const res = await importJson([
      { prioridade: '1', lead: 'Carla Souza', telefone: '5561999990201', pedido: 'p', ultima: '' },
      { prioridade: '1', lead: 'DIEGO', telefone: '5561999990202', pedido: 'p', ultima: '', texto: '' },
      { prioridade: '1', lead: 'eva', telefone: '5561999990203', pedido: 'p', ultima: '', texto: 'Oi {nome}! Tudo bem?' },
      { prioridade: '1', lead: '123', telefone: '5561999990204', pedido: 'p', ultima: '', texto: 'Texto livre do importador' },
      { prioridade: '1', lead: 'Fábio', telefone: '5561999990205', pedido: 'p', ultima: '', texto: 'Olá Fábio, aqui é ______!' },
    ])
    expect(res.status).toBe(200)
    expect(repo.state.rows.get('5561999990201')?.texto_pronto).toBe('')
    const board = await boardAs(ADMIN)
    expect(leadOf(board, '5561999990201').texto_pronto).toBe(DEFAULT_LEAD_TEXT.replace('{nome}', 'Carla'))
    expect(leadOf(board, '5561999990202').texto_pronto).toMatch(/^Olá Diego,\n/)
    expect(leadOf(board, '5561999990203').texto_pronto).toBe(DEFAULT_LEAD_TEXT.replace('{nome}', 'Eva'))
    expect(leadOf(board, '5561999990204').texto_pronto.split('\n')[0]).toBe('Olá,')
    for (const p of ['5561999990203', '5561999990204']) {
      expect(repo.state.rows.get(p)?.texto_pronto).toBe('')
      expect(leadOf(board, p).texto_personalizado).toBe(false)
    }
    expect(leadOf(board, '5561999990205').texto_pronto).toMatch(NEW_FIRST_LINE_RE)
  })

  it('reimportar não sobrescreve edição manual nem apaga eventos; linha sem mudança não troca a versão', async () => {
    const v = leadOf(await boardAs(ADMIN), LEAD_A).versao
    await patch(LEAD_A, { prioridade: '0', pedido: 'Editado à mão', versao: v })
    await event({ lead_phone: LEAD_A, status: 'Atendido' }, ATTENDANT)
    const edited = repo.state.rows.get(LEAD_A)!

    await importJson([
      { prioridade: '3', lead: 'Outro Nome', telefone: LEAD_A, pedido: 'Do importador', ultima: 'msg nova', texto: 'Outro texto' },
    ])
    const after = repo.state.rows.get(LEAD_A)!
    expect(after).toMatchObject({ prioridade: '0', pedido: 'Editado à mão', nome: edited.nome, ultima: 'msg nova', updated_by: 'admin' })
    expect(leadOf(await boardAs(ADMIN), LEAD_A).eventos).toHaveLength(1)

    const version = repo.state.rows.get(LEAD_CUSTOM)!.updated_at
    await importJson([{ prioridade: '1', lead: 'Bia', telefone: LEAD_CUSTOM, pedido: 'Quer 2 quartos', ultima: '' }])
    expect(repo.state.rows.get(LEAD_CUSTOM)!.updated_at).toBe(version)
    expect(repo.state.rows.get(LEAD_CUSTOM)!.texto_pronto).toBe('Oi {nome}, tudo certo? Sou ______.')
  })
})

describe('adendo 2: texto da importação não é personalizado', () => {
  const importJson = (leads: unknown[]) =>
    postImport(makeRequest('/api/leads/import', { method: 'POST', rawBody: JSON.stringify({ leads }) }))
  const PANDORA = (first: string) => DEFAULT_LEAD_TEXT.replace(' {nome}', first ? ` ${first}` : '')
  const IMP = '5561999990401' // importado com texto "Eu sou o ______" do gerador
  const IMP_EN = '5561999990402' // importado com texto em inglês do gerador
  const IMP_LEGACY = '5561999990403' // linha legada sem updated_by
  const MAN = '5561999990404' // texto gravado à mão
  const NOVO = '5561999990405'
  const GENERATOR_PT = 'Oi, tudo bem? Eu sou o ______, corretor do Terranoá. Vi seu interesse e queria te ajudar.'
  const GENERATOR_EN = "Hi! I'm ______, real estate broker. Saw your interest and would like to help."

  beforeEach(() => {
    for (const r of [
      row(IMP, { nome: 'Paula Teste', texto_pronto: GENERATOR_PT, updated_by: 'admin (importação)' }),
      row(IMP_EN, { nome: 'Kevin Teste', texto_pronto: GENERATOR_EN, updated_by: 'admin (importação)' }),
      row(IMP_LEGACY, { nome: 'Otto Teste', texto_pronto: 'Oi, tudo bem? Aqui é do time de corretores.', updated_by: null }),
      row(MAN, { nome: 'Rita Teste', texto_pronto: 'Rita, sou ______ — texto meu {nome}', updated_by: 'admin' }),
    ]) {
      repo.state.rows.set(r.phone, { ...r, updated_at: '2026-12-01T12:00:00.000Z' })
    }
  })

  it('board: linha importada (ou legada) com texto salvo → padrão Pandora; manual → mantém', async () => {
    const board = await boardAs(ATTENDANT)
    expect(leadOf(board, IMP)).toMatchObject({ texto_pronto: PANDORA('Paula'), texto_modelo: DEFAULT_LEAD_TEXT, texto_personalizado: false })
    expect(leadOf(board, IMP_EN)).toMatchObject({ texto_pronto: PANDORA('Kevin'), texto_personalizado: false })
    expect(leadOf(board, IMP_LEGACY)).toMatchObject({ texto_pronto: PANDORA('Otto'), texto_personalizado: false })
    expect(leadOf(board, MAN)).toMatchObject({
      texto_pronto: 'Rita, sou ______ — texto meu Rita',
      texto_modelo: 'Rita, sou ______ — texto meu {nome}',
      texto_personalizado: true,
    })
  })

  it('import com texto custom: lead novo e existente de importação → \'\'; manual não é sobrescrito', async () => {
    const res = await importJson([
      { prioridade: '1', lead: 'Paula Teste', telefone: IMP, pedido: 'p', ultima: '', texto: 'Texto custom novo' },
      { prioridade: '1', lead: 'Rita Teste', telefone: MAN, pedido: 'p', ultima: '', texto: 'Texto custom novo' },
      { prioridade: '1', lead: 'Nico Teste', telefone: NOVO, pedido: 'p', ultima: '', texto: GENERATOR_PT },
    ])
    expect(res.status).toBe(200)
    expect(repo.state.rows.get(IMP)!.texto_pronto).toBe('')
    expect(repo.state.rows.get(NOVO)!.texto_pronto).toBe('')
    expect(repo.state.rows.get(MAN)!).toMatchObject({ texto_pronto: 'Rita, sou ______ — texto meu {nome}', updated_by: 'admin' })
    const board = await boardAs(ADMIN)
    expect(leadOf(board, NOVO).texto_pronto).toBe(PANDORA('Nico'))
    expect(leadOf(board, IMP).texto_pronto).toBe(PANDORA('Paula'))
  })

  it('patch de prioridade em linha importada → texto vira \'\' e o board mostra Pandora', async () => {
    const v = leadOf(await boardAs(ADMIN), IMP).versao
    expect((await patch(IMP, { prioridade: '0', versao: v })).status).toBe(200)
    expect(repo.state.rows.get(IMP)!).toMatchObject({ prioridade: '0', texto_pronto: '', updated_by: 'admin' })
    expect(leadOf(await boardAs(ADMIN), IMP)).toMatchObject({ texto_pronto: PANDORA('Paula'), texto_personalizado: false })

    // Sem versão (cliente antigo) e linha legada: mesmo cuidado.
    expect((await patch(IMP_LEGACY, { oculto: false })).status).toBe(200)
    expect(repo.state.rows.get(IMP_LEGACY)!.texto_pronto).toBe('')
  })

  it('patch em linha manual sem texto no input mantém o texto manual', async () => {
    const v = leadOf(await boardAs(ADMIN), MAN).versao
    expect((await patch(MAN, { pedido: 'Novo pedido', versao: v })).status).toBe(200)
    expect(repo.state.rows.get(MAN)!.texto_pronto).toBe('Rita, sou ______ — texto meu {nome}')
  })

  it('patch com texto custom → personalizado; texto padrão → \'\'', async () => {
    let v = leadOf(await boardAs(ADMIN), IMP).versao
    expect((await patch(IMP, { texto_pronto: 'Oi {nome}, sou eu de novo', versao: v })).status).toBe(200)
    let lead = leadOf(await boardAs(ADMIN), IMP)
    expect(lead).toMatchObject({ texto_pronto: 'Oi Paula, sou eu de novo', texto_personalizado: true })

    v = lead.versao
    expect((await patch(IMP, { texto_pronto: DEFAULT_LEAD_TEXT, versao: v })).status).toBe(200)
    lead = leadOf(await boardAs(ADMIN), IMP)
    expect(repo.state.rows.get(IMP)!.texto_pronto).toBe('')
    expect(lead.texto_personalizado).toBe(false)
  })

  it('nome inválido → "Olá," mesmo em linha importada com texto próprio', async () => {
    repo.state.rows.set(IMP, { ...repo.state.rows.get(IMP)!, nome: '61 99999-0401' })
    const lead = leadOf(await boardAs(ATTENDANT), IMP)
    expect(lead.texto_pronto).toBe(PANDORA(''))
    expect(lead.texto_pronto.split('\n')[0]).toBe('Olá,')
  })

  it('409 devolve texto_modelo padrão para linha importada', async () => {
    const res = await patch(IMP, { prioridade: '3', versao: 'versao-velha' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(JSON.stringify(body)).toContain('Sou a Pandora')
    expect(JSON.stringify(body)).not.toContain('Terranoá')
    expect(repo.state.rows.get(IMP)!.prioridade).toBe('1')
  })

  it('criar lead do inbox editando a prioridade grava texto \'\'', async () => {
    expect((await patch(INBOX_PHONE, { prioridade: '0', versao: null })).status).toBe(200)
    expect(repo.state.rows.get(INBOX_PHONE)!).toMatchObject({ texto_pronto: '', updated_by: 'admin', origem: 'inbox' })
  })
})
