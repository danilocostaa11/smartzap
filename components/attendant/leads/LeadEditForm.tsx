'use client'

/**
 * Formulário inline "Editar" (só admin). Rascunho guardado no LeadBoardView por telefone.
 */
import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { PatchLeadPayload } from '@/services/leadBoardService'
import { errorBoxStyle, errorMessage, inputStyle, labelStyle, primaryButtonStyle, secondaryButtonStyle } from './lead-ui'

export interface LeadEditDraft {
  nome: string
  prioridade: string
  pedido: string
  texto_pronto: string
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
    setSaving(true)
    try {
      await onSubmit({
        nome: draft.nome.trim(),
        prioridade: draft.prioridade,
        pedido: draft.pedido.trim(),
        texto_pronto: draft.texto_pronto,
      })
      onSaved()
    } catch (err) {
      setError(errorMessage(err))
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
        Texto pronto (use ______ para o nome de quem envia)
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
