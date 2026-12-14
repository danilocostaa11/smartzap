// @vitest-environment node
/**
 * Histórico completo por lead: próximo passo, autoria pelo acesso (token/admin), trilha de
 * alterações (antes → depois) gravada no PATCH e na importação, visível ao reabrir (novo GET).
 * Dados fictícios; repo em memória; tokens fictícios A e B.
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

import { T, TOKENS, makeRequest } from '@/tests/helpers/attendant-token-fixtures'
import { createInMemoryLeadRepo, type InMemoryLeadRepo } from '@/tests/helpers/in-memory-lead-repo'
import type { LeadItem } from '@/lib/leads/constants'
import type { LeadBoardRow } from '@/lib/leads/repo'
import {
  buildLeadHistory,
  describeChange,
  formatHistoryDateTime,
} from '@/components/attendant/leads/lead-board-filters'
import { GET as getBoard } from './board/route'
import { PATCH as patchBoard } from './board/[phone]/route'
import { POST as postEvent } from './events/route'
import { POST as postImport } from './import/route'

const LEAD = '5561999990201'
const LEAD_2 = '5561999990202'
const INBOX_PHONE = '5561999990204'

const TOKEN_A = T.leadsOnly
const TOKEN_B = T.leadsOnlyB
const NAME_A = TOKENS[TOKEN_A].name
const NAME_B = TOKENS[TOKEN_B].name
const ADMIN = undefined

const row = (phone: string, extra: Partial<LeadBoardRow> = {}): LeadBoardRow => ({
  phone,
  nome: 'Cliente Fictício',
  prioridade: '2',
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

async function boardAs(token: string | undefined): Promise<{ leads: LeadItem[] }> {
  const res = await getBoard(makeRequest('/api/leads/board', { token }))
  expect(res.status).toBe(200)
  return res.json()
}
const leadOf = (board: { leads: LeadItem[] }, phone: string) => board.leads.find((l) => l.phone === phone)!
const patch = (phone: string, body: Record<string, unknown>, token?: string) =>
  patchBoard(makeRequest(`/api/leads/board/${phone}`, { method: 'PATCH', body, token }), params(phone))
const event = (body: Record<string, unknown>, token?: string) =>
  postEvent(makeRequest('/api/leads/events', { method: 'POST', body, token }))
const importJson = (body: unknown) => postImport(makeRequest('/api/leads/import', { method: 'POST', body }))

/** Instante redondo (minuto cheio) N horas atrás. */
const hoursAgo = (h: number) => {
  const t = Date.now() - h * 3600_000
  return new Date(t - (t % 60_000)).toISOString()
}
/** dd/mm/aaaa HH:mm em Brasília calculado à mão (UTC−3, sem horário de verão desde 2019). */
const spManual = (iso: string) => {
  const d = new Date(new Date(iso).getTime() - 3 * 3600_000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

beforeEach(() => {
  mocks.validateSession.mockReset()
  mocks.validateSession.mockResolvedValue(true)
  repo = createInMemoryLeadRepo({
    rows: [row(LEAD), row(LEAD_2, { nome: 'Outra Cliente' })],
    conversations: [
      {
        id: 'c-inbox',
        phone: `+${INBOX_PHONE}`,
        handoff_summary: null,
        last_message_preview: 'Oi',
        last_message_at: new Date(Date.now() - 3600_000).toISOString(),
        contact_name: 'Contato Inbox',
      },
    ],
  })
  mocks.repo.current = repo
  vi.stubEnv('HANDOFF_ALERT_ENABLED', 'false')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('feedback + próximo passo de dois atendentes', () => {
  it('sessões A e B registram; admin (terceira sessão) e a reabertura veem tudo com autor e data/hora', async () => {
    const atA = hoursAgo(5)
    const atB = hoursAgo(2)
    const a = await event(
      {
        lead_phone: LEAD,
        status: 'Chamado, sem resposta',
        occurred_at: atA,
        note: 'Não atendeu',
        next_step: 'Tentar de novo amanhã 10h',
        actor_name: 'Nome digitado (ignorado)',
      },
      TOKEN_A
    )
    expect(a.status).toBe(201)
    const b = await event(
      { lead_phone: LEAD, status: 'Visita agendada', occurred_at: atB, note: 'Gostou da planta', next_step: 'Visita sábado 9h' },
      TOKEN_B
    )
    expect(b.status).toBe(201)

    // Gravado com o autor do token (nunca o do corpo) e o id do token.
    expect(repo.state.events.map((e) => [e.actor_name, e.actor_type, e.attendant_token_id])).toEqual([
      [NAME_A, 'atendente', TOKENS[TOKEN_A].id],
      [NAME_B, 'atendente', TOKENS[TOKEN_B].id],
    ])

    for (const attempt of ['primeira abertura', 'reabertura']) {
      const lead = leadOf(await boardAs(ADMIN), LEAD)
      expect(lead.eventos, attempt).toMatchObject([
        { status: 'Visita agendada', actor_name: NAME_B, note: 'Gostou da planta', next_step: 'Visita sábado 9h', occurred_at: atB },
        { status: 'Chamado, sem resposta', actor_name: NAME_A, note: 'Não atendeu', next_step: 'Tentar de novo amanhã 10h', occurred_at: atA },
      ])
      const history = buildLeadHistory(lead)
      expect(history.map((h) => h.kind)).toEqual(['evento', 'evento'])
      expect(history.map((h) => formatHistoryDateTime(h.at))).toEqual([spManual(atB), spManual(atA)])
    }

    // O próprio atendente (sessão A) também vê o histórico de contatos dos dois.
    const asA = leadOf(await boardAs(TOKEN_A), LEAD)
    expect(asA.eventos.map((e) => e.actor_name)).toEqual([NAME_B, NAME_A])
    expect(asA.eventos[0].next_step).toBe('Visita sábado 9h')
  })

  it('próximo passo é opcional e tem limite de tamanho', async () => {
    expect((await event({ lead_phone: LEAD, status: 'Atendido' }, TOKEN_A)).status).toBe(201)
    expect(repo.state.events[0].next_step).toBeNull()
    const tooLong = await event({ lead_phone: LEAD, status: 'Atendido', next_step: 'x'.repeat(501) }, TOKEN_A)
    expect(tooLong.status).toBe(400)
    expect((await event({ lead_phone: LEAD, status: 'Atendido', next_step: '   ' }, TOKEN_A)).status).toBe(201)
    expect(repo.state.events[1].next_step).toBeNull()
  })
})

describe('trilha de alterações', () => {
  it('edição gera linha com antes/depois e autor admin; aparece no histórico do admin ao reabrir', async () => {
    const before = leadOf(await boardAs(ADMIN), LEAD)
    const res = await patch(LEAD, { prioridade: '1', pedido: 'Agora quer 3 quartos', nome: 'Cliente Fictício', versao: before.versao })
    expect(res.status).toBe(200)

    // Só os campos que mudaram (nome enviado igual não entra).
    expect(repo.state.changes).toHaveLength(2)
    expect(repo.state.changes.map((c) => [c.campo, c.valor_anterior, c.valor_novo, c.actor_name, c.actor_type, c.attendant_token_id])).toEqual([
      ['prioridade', '2', '1', 'admin', 'admin', null],
      ['pedido', 'Quer 2 quartos', 'Agora quer 3 quartos', 'admin', 'admin', null],
    ])
    // updated_by continua com o significado antigo (edição manual).
    expect(repo.state.rows.get(LEAD)?.updated_by).toBe('admin')

    await event({ lead_phone: LEAD, status: 'Atendido', note: 'Confirmou 3 quartos' }, TOKEN_A)

    const reopened = leadOf(await boardAs(ADMIN), LEAD)
    expect(reopened.alteracoes).toHaveLength(2)
    const history = buildLeadHistory(reopened)
    expect(history[0].kind).toBe('evento') // registrado depois da edição
    const changes = history.filter((h) => h.kind === 'alteracao')
    expect(changes.map((h) => (h.kind === 'alteracao' ? describeChange(h.change, { '1': 'Quentes', '2': 'Mornos' }) : ''))).toEqual(
      expect.arrayContaining(['Prioridade: Mornos → Quentes', 'Pedido: Quer 2 quartos → Agora quer 3 quartos'])
    )
    for (const h of changes) expect(formatHistoryDateTime(h.at)).toBe(spManual(h.at))
  })

  it('atendente continua vendo só o histórico de contatos (sem a trilha) e sem poder editar', async () => {
    const v = leadOf(await boardAs(ADMIN), LEAD).versao
    expect((await patch(LEAD, { pedido: 'Mudou', versao: v })).status).toBe(200)
    expect(leadOf(await boardAs(TOKEN_A), LEAD).alteracoes).toEqual([])
    const denied = await patch(LEAD, { pedido: 'Tentativa', versao: leadOf(await boardAs(TOKEN_B), LEAD).versao }, TOKEN_B)
    expect(denied.status).toBe(403)
    expect(repo.state.changes).toHaveLength(1)
  })

  it('edição concorrente continua com 409 (PR #20) e o conflito não grava trilha', async () => {
    const v = leadOf(await boardAs(ADMIN), LEAD).versao
    expect((await patch(LEAD, { pedido: 'Sessão 1', versao: v })).status).toBe(200)
    const second = await patch(LEAD, { pedido: 'Sessão 2', versao: v })
    expect(second.status).toBe(409)
    expect((await second.json()).code).toBe('conflict')
    expect(repo.state.rows.get(LEAD)?.pedido).toBe('Sessão 1')
    expect(repo.state.changes.map((c) => c.valor_novo)).toEqual(['Sessão 1'])
  })

  it('oculto e lead do inbox: antes = valores que o painel mostrava', async () => {
    const v = leadOf(await boardAs(ADMIN), LEAD_2).versao
    expect((await patch(LEAD_2, { oculto: true, versao: v })).status).toBe(200)
    expect((await patch(INBOX_PHONE, { prioridade: '0', versao: null })).status).toBe(200)
    expect(repo.state.changes.map((c) => [c.lead_phone, c.campo, c.valor_anterior, c.valor_novo])).toEqual([
      [LEAD_2, 'oculto', 'false', 'true'],
      [INBOX_PHONE, 'prioridade', '2', '0'],
    ])
    const hidden = leadOf(await boardAs(ADMIN), LEAD_2)
    expect(describeChange(hidden.alteracoes[0])).toBe('Oculto: não → sim')
  })

  it('falha ao gravar a trilha não desfaz nem quebra a edição (fica no log)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    repo.insertChanges = async () => {
      throw new Error('falha simulada')
    }
    const v = leadOf(await boardAs(ADMIN), LEAD).versao
    expect((await patch(LEAD, { pedido: 'Salvo mesmo assim', versao: v })).status).toBe(200)
    expect(repo.state.rows.get(LEAD)?.pedido).toBe('Salvo mesmo assim')
    expect(err).toHaveBeenCalled()
  })
})

describe('importação', () => {
  it('import que muda valor registra autor "importado"; reimportar igual não gera linha', async () => {
    const json = { leads: [{ telefone: LEAD, lead: 'Cliente Fictício', prioridade: '1', pedido: 'Quer casa' }] }
    expect((await importJson(json)).status).toBe(200)
    expect(repo.state.changes.map((c) => [c.campo, c.valor_anterior, c.valor_novo, c.actor_name, c.actor_type])).toEqual([
      ['prioridade', '2', '1', 'importado', 'importado'],
      ['pedido', 'Quer 2 quartos', 'Quer casa', 'importado', 'importado'],
    ])
    expect((await importJson(json)).status).toBe(200)
    expect(repo.state.changes).toHaveLength(2)
    expect(leadOf(await boardAs(ADMIN), LEAD).alteracoes.every((c) => c.actor_name === 'importado')).toBe(true)
  })

  it('lead editado à mão: importação não sobrescreve, logo não gera trilha', async () => {
    const v = leadOf(await boardAs(ADMIN), LEAD).versao
    expect((await patch(LEAD, { pedido: 'Manual', versao: v })).status).toBe(200)
    await importJson({ leads: [{ telefone: LEAD, pedido: 'Do arquivo' }] })
    expect(repo.state.rows.get(LEAD)?.pedido).toBe('Manual')
    expect(repo.state.changes.map((c) => c.actor_name)).toEqual(['admin'])
  })
  it('texto: import com texto não gera trilha de texto; texto manual entra; limpeza implícita não', async () => {
    const IMP_TEXT = 'Oi, tudo bem? Eu sou o ______, corretor do Terranoá.'
    repo.state.rows.set(LEAD_2, { ...repo.state.rows.get(LEAD_2)!, texto_pronto: IMP_TEXT, updated_by: 'admin (importação)' })
    // Import com texto próprio: o texto do arquivo é ignorado e a limpeza ('') não vai para a trilha.
    await importJson({ leads: [{ telefone: LEAD_2, lead: 'Outra Cliente', texto: 'Texto do arquivo' }] })
    expect(repo.state.rows.get(LEAD_2)?.texto_pronto).toBe('')
    expect(repo.state.changes).toHaveLength(0)

    // Linha importada (texto salvo) vira manual pela prioridade: texto '' sem linha de texto na trilha.
    repo.state.rows.set(LEAD_2, { ...repo.state.rows.get(LEAD_2)!, texto_pronto: IMP_TEXT, updated_by: 'admin (importação)' })
    let v = leadOf(await boardAs(ADMIN), LEAD_2).versao
    expect((await patch(LEAD_2, { prioridade: '1', versao: v })).status).toBe(200)
    expect(repo.state.rows.get(LEAD_2)?.texto_pronto).toBe('')
    expect(repo.state.changes.map((c) => c.campo)).toEqual(['prioridade'])

    // Texto gravado à mão entra normalmente; numa linha importada o "antes" é o padrão ('').
    repo.state.rows.set(LEAD_2, { ...repo.state.rows.get(LEAD_2)!, texto_pronto: IMP_TEXT, updated_by: 'admin (importação)' })
    v = leadOf(await boardAs(ADMIN), LEAD_2).versao
    expect((await patch(LEAD_2, { texto_pronto: 'Oi {nome}, texto meu', versao: v })).status).toBe(200)
    expect(repo.state.changes.at(-1)).toMatchObject({ campo: 'texto_pronto', valor_anterior: '', valor_novo: 'Oi {nome}, texto meu', actor_name: 'admin' })
    expect(leadOf(await boardAs(ADMIN), LEAD_2)).toMatchObject({ texto_pronto: 'Oi Outra, texto meu', texto_personalizado: true })

    // Texto manual → outro texto manual: antes/depois reais.
    v = leadOf(await boardAs(ADMIN), LEAD_2).versao
    expect((await patch(LEAD_2, { texto_pronto: 'Texto 2 {nome}', versao: v })).status).toBe(200)
    expect(repo.state.changes.at(-1)).toMatchObject({ campo: 'texto_pronto', valor_anterior: 'Oi {nome}, texto meu', valor_novo: 'Texto 2 {nome}' })
  })
})

describe('somente inclusão (repo)', () => {
  it('repo não expõe update/delete de eventos nem da trilha; linhas gravadas são imutáveis', async () => {
    await event({ lead_phone: LEAD, status: 'Atendido', next_step: 'Ligar' }, TOKEN_A)
    const v = leadOf(await boardAs(ADMIN), LEAD).versao
    await patch(LEAD, { pedido: 'Novo', versao: v })

    const methods = Object.keys(repo).filter((k) => typeof (repo as unknown as Record<string, unknown>)[k] === 'function')
    expect(methods.filter((m) => /(update|delete|remove).*(event|change)/i.test(m))).toEqual([])
    expect(() => {
      ;(repo.state.events[0] as { note: string | null }).note = 'adulterado'
    }).toThrow()
    expect(() => {
      ;(repo.state.changes[0] as { valor_novo: string | null }).valor_novo = 'adulterado'
    }).toThrow()
  })
})
