'use client'

/**
 * Formulário inline "Editar" (só admin). Rascunho guardado no LeadBoardView por telefone
 * (sobrevive à atualização automática e ao recarregar a aba).
 * Envia só os campos alterados + a versão de quando a edição abriu: se outra pessoa salvou
 * antes, o servidor responde 409, nada é sobrescrito e o formulário mostra os valores atuais.
 */
import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { conflictStateOf, type LeadConflictState, type PatchLeadPayload } from '@/services/leadBoardService'
import { errorBoxStyle, errorMessage, inputStyle, labelStyle, primaryButtonStyle, secondaryButtonStyle } from './lead-ui'

export interface LeadEditFields {
  nome: string
  prioridade: string
  pedido: string
  texto_pronto: string
}

export interface LeadEditDraft extends LeadEditFields {
  /** Valores de quando a edição abriu (para enviar só o que mudou). */
  initial: LeadEditFields
  /** LeadItem.versao de quando a edição abriu. */
  versao: string | null
  /** Estado do servidor no último 409 (mostrado ao usuário). */
  conflict?: LeadConflictState | null
}

/** Campos alterados no rascunho (comparados com os valores de quando a edição abriu). */
export function changedFields(draft: LeadEditDraft): PatchLeadPayload {
  const out: PatchLeadPayload = {}
  const nome = draft.nome.trim()
  const pedido = draft.pedido.trim()
  if (nome !== draft.initial.nome.trim()) out.nome = nome
  if (draft.prioridade !== draft.initial.prioridade) out.prioridade = draft.prioridade
  if (pedido !== draft.initial.pedido.trim()) out.pedido = pedido
  if (draft.texto_pronto.trim() !== draft.initial.texto_pronto.trim()) out.texto_pronto = draft.texto_pronto
  return out
}

interface LeadEditFormProps {
  phone: string
  draft: LeadEditDraft
  prioridades: Record<string, string>
  onChange: (draft: LeadEditDraft) => void
  onCancel: () => void
  onSubmit: (payload: PatchLeadPayload) => Promise<unknown>
  onSaved: () => void
}

export function LeadEditForm({ phone, draft, prioridades, onChange, onCancel, onSubmit, onSaved }: LeadEditFormProps) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const idBase = `ed-${phone}`
  const options = Object.entries(prioridades)
  if (draft.prioridade && !(draft.prioridade in prioridades)) {
    options.push([draft.prioridade, draft.prioridade])
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    const changes = changedFields(draft)
    if (Object.keys(changes).length === 0) {
      onSaved()
      return
    }
    setSaving(true)
    try {
      await onSubmit({ ...changes, versao: draft.versao })
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
      const current = conflictStateOf(err)
      if (current) {
        // Próximo "Salvar" grava sobre a versão atual (decisão consciente do usuário).
        onChange({ ...draft, versao: current.versao, conflict: current })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="mt-3 flex flex-col gap-3 rounded-xl p-3"
      style={{ border: '1px dashed var(--geist-border)', backgroundColor: 'var(--geist-background-secondary)' }}
    >
      <p className="text-sm font-semibold" style={{ color: 'var(--geist-foreground)' }}>
        Editar lead
      </p>
      <label style={labelStyle} htmlFor={`${idBase}-nome`}>
        Nome
        <input
          id={`${idBase}-nome`}
          style={inputStyle}
          value={draft.nome}
          onChange={(e) => onChange({ ...draft, nome: e.target.value })}
        />
      </label>
      <label style={labelStyle} htmlFor={`${idBase}-prio`}>
        Prioridade
        <select
          id={`${idBase}-prio`}
          style={inputStyle}
          value={draft.prioridade}
          onChange={(e) => onChange({ ...draft, prioridade: e.target.value })}
        >
          {options.map(([code, label]) => (
            <option key={code} value={code}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label style={labelStyle} htmlFor={`${idBase}-pedido`}>
        Pedido
        <textarea
          id={`${idBase}-pedido`}
          style={{ ...inputStyle, minHeight: 64, resize: 'vertical' }}
          value={draft.pedido}
          onChange={(e) => onChange({ ...draft, pedido: e.target.value })}
        />
      </label>
      <label style={labelStyle} htmlFor={`${idBase}-texto`}>
        Texto pronto ({'{nome}'} = primeiro nome do lead; ______ = nome de quem envia; apague tudo para voltar ao
        padrão)
        <textarea
          id={`${idBase}-texto`}
          style={{ ...inputStyle, minHeight: 120, resize: 'vertical' }}
          value={draft.texto_pronto}
          onChange={(e) => onChange({ ...draft, texto_pronto: e.target.value })}
        />
      </label>
      {error && (
        <p role="alert" style={errorBoxStyle}>
          {error}
        </p>
      )}
      {draft.conflict && (
        <div className="text-sm break-words" style={{ ...errorBoxStyle, whiteSpace: 'pre-wrap' }}>
          <strong>Valores atuais no servidor:</strong>
          {'\n'}Nome: {draft.conflict.nome || '—'}
          {'\n'}Prioridade: {prioridades[draft.conflict.prioridade] ?? draft.conflict.prioridade}
          {'\n'}Pedido: {draft.conflict.pedido || '—'}
          {'\n'}Texto: {draft.conflict.texto_modelo || '—'}
          {'\n'}Salvar de novo grava os seus valores por cima destes.
        </div>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={saving}
          className="flex flex-1 items-center justify-center gap-2 disabled:opacity-60"
          style={primaryButtonStyle}
        >
          {saving && <Loader2 size={16} className="animate-spin" />}
          Salvar alterações
        </button>
        <button type="button" onClick={onCancel} disabled={saving} style={secondaryButtonStyle}>
          Cancelar
        </button>
      </div>
    </form>
  )
}
