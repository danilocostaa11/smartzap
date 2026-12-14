/**
 * Estado de salvamento/atualização do painel de leads + aviso de falha no formulário
 * (Testing Library, dados fictícios).
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { LeadApiError } from '@/services/leadBoardService'
import { LeadEventForm } from './LeadEventForm'
import { LeadEditForm, changedFields, type LeadEditDraft } from './LeadEditForm'
import { buildLeadList } from '@/lib/leads/board'
import { DEFAULT_LEAD_TEXT } from '@/lib/leads/message'
import { INITIAL_SAVE_STATE, describeSaveState, describeSyncState, saveReducer } from './lead-sync-status'

describe('estado de salvamento', () => {
  it('salvando → salvo; falha fica visível até o próximo sucesso', () => {
    let s = saveReducer(INITIAL_SAVE_STATE, { type: 'start' })
    expect(describeSaveState(s)).toEqual({ tone: 'saving', label: 'Salvando…' })
    s = saveReducer(s, { type: 'error', message: 'Sem conexão com a internet. Nada foi salvo — tente de novo.' })
    expect(describeSaveState(s).tone).toBe('error')
    expect(describeSaveState(s).label).toBe('Falha ao salvar: Sem conexão com a internet. Nada foi salvo — tente de novo.')
    s = saveReducer(s, { type: 'start' })
    expect(describeSaveState(s).tone).toBe('saving')
    s = saveReducer(s, { type: 'success', at: new Date(2026, 11, 13, 9, 5).getTime() })
    expect(describeSaveState(s)).toEqual({ tone: 'saved', label: 'Salvo às 09:05' })
  })

  it('erro vazio ainda gera mensagem; dismiss limpa', () => {
    const s = saveReducer(saveReducer(INITIAL_SAVE_STATE, { type: 'start' }), { type: 'error', message: '' })
    expect(describeSaveState(s).label).toBe('Falha ao salvar: Erro ao salvar')
    expect(describeSaveState(saveReducer(s, { type: 'dismiss' })).tone).toBe('idle')
  })
})

describe('estado de atualização', () => {
  const last = new Date(2026, 11, 13, 14, 30, 0).getTime()
  const base = { online: true, isError: false, lastSuccessAt: last, now: last + 5_000, refreshMs: 10_000 }

  it('em dia', () => {
    expect(describeSyncState(base)).toEqual({ stale: false, label: 'Atualizado às 14:30:00' })
  })
  it('offline / falha / parado há mais de 3 intervalos → "sem atualizar desde HH:MM"', () => {
    expect(describeSyncState({ ...base, online: false })).toEqual({ stale: true, label: 'Sem internet — sem atualizar desde 14:30' })
    expect(describeSyncState({ ...base, isError: true })).toEqual({ stale: true, label: 'Falha ao atualizar — sem atualizar desde 14:30' })
    expect(describeSyncState({ ...base, now: last + 31_000 })).toEqual({ stale: true, label: 'Sem atualizar desde 14:30' })
  })
})

describe('formulários: falha de salvamento aparece e o rascunho fica', () => {
  it('registrar contato: erro do servidor aparece no formulário e não chama onSaved', async () => {
    const onSaved = vi.fn()
    const onSubmit = vi.fn().mockRejectedValue(new LeadApiError('Banco de dados indisponível', 503))
    render(
      createElement(LeadEventForm, {
        phone: '5561999990001',
        draft: { status: 'Atendido', occurredAtLocal: '2026-12-13T10:00', note: 'nota de teste' },
        onChange: vi.fn(),
        onCancel: vi.fn(),
        onSubmit,
        onSaved,
      })
    )
    fireEvent.click(screen.getByRole('button', { name: /Salvar registro/ }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Banco de dados indisponível'))
    expect(onSaved).not.toHaveBeenCalled()
    expect((screen.getByLabelText(/Observação/) as HTMLTextAreaElement).value).toBe('nota de teste')
  })

  it('editar: envia só o que mudou + versão; 409 mostra valores atuais e mantém o rascunho', async () => {
    const fields = { nome: 'Ana', prioridade: '1', pedido: 'Quer visitar', texto_pronto: 'Oi {nome}' }
    const draft: LeadEditDraft = { ...fields, pedido: 'Quer comprar', initial: { ...fields }, versao: 'v1', conflict: null }
    expect(changedFields(draft)).toEqual({ pedido: 'Quer comprar' })

    const current = { phone: '5561999990001', nome: 'Ana', prioridade: '0', pedido: 'Mudado por outra pessoa', texto_modelo: 'Oi {nome}', oculto: false, versao: 'v2', updated_at: 'v2', updated_by: 'admin' }
    const onSubmit = vi.fn().mockRejectedValue(new LeadApiError('Este lead foi alterado por outra pessoa', 409, { code: 'conflict', current }))
    const onChange = vi.fn()
    const onSaved = vi.fn()
    render(
      createElement(LeadEditForm, {
        phone: '5561999990001',
        draft,
        prioridades: { '0': 'Pediram corretor', '1': 'Quentes' },
        onChange,
        onCancel: vi.fn(),
        onSubmit,
        onSaved,
      })
    )
    fireEvent.click(screen.getByRole('button', { name: /Salvar alterações/ }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/alterado por outra pessoa/))
    expect(onSubmit).toHaveBeenCalledWith({ pedido: 'Quer comprar', versao: 'v1' })
    expect(onSaved).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenCalledWith({ ...draft, versao: 'v2', conflict: current })
  })

  it('editar lead importado: campo de texto mostra o padrão e salvar sem mexer não envia o texto importado', async () => {
    const [lead] = buildLeadList({
      rows: [
        {
          phone: '5561999990501',
          nome: 'Paula Teste',
          prioridade: '1',
          pedido: 'p',
          texto_pronto: 'Oi, tudo bem? Eu sou o ______, corretor do Terranoá.',
          ultima: null,
          oculto: false,
          conversation_id: null,
          origem: 'importado',
          updated_at: 'v1',
          updated_by: 'admin (importação)',
        },
      ],
      conversations: [],
      events: [],
      config: { titulo: '', nota: '', prioridades: {}, prioridade_inbox: '1', nome_admin: 'admin' },
      ownerPhone: null,
      includeHidden: true,
    })
    // Igual a LeadBoardView.handleOpenEdit
    const fields = { nome: lead.nome, prioridade: lead.prioridade, pedido: lead.pedido, texto_pronto: lead.texto_modelo }
    const draft: LeadEditDraft = { ...fields, prioridade: '0', initial: { ...fields }, versao: lead.versao, conflict: null }
    const onSubmit = vi.fn().mockResolvedValue({})
    render(
      createElement(LeadEditForm, {
        phone: lead.phone,
        draft,
        prioridades: { '0': 'Pediram corretor', '1': 'Quentes' },
        onChange: vi.fn(),
        onCancel: vi.fn(),
        onSubmit,
        onSaved: vi.fn(),
      })
    )
    expect((screen.getByLabelText(/Texto pronto/) as HTMLTextAreaElement).value).toBe(DEFAULT_LEAD_TEXT)
    fireEvent.click(screen.getByRole('button', { name: /Salvar alterações/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ prioridade: '0', versao: 'v1' }))
  })
})
