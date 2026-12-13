'use client'

/**
 * Formulário inline "Registrar contato". O rascunho vive no LeadBoardView (por telefone),
 * então não se perde quando a lista é atualizada (a cada 10 s) nem ao recarregar a aba.
 */
import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { LEAD_NEXT_STEP_MAX, LEAD_STATUSES, type LeadStatus } from '@/lib/leads/constants'
import type { RegisterLeadEventInput } from '@/services/leadBoardService'
import { errorBoxStyle, errorMessage, inputStyle, labelStyle, primaryButtonStyle, secondaryButtonStyle } from './lead-ui'

export const LEAD_NOTE_MAX = 1000

export interface LeadEventDraft {
  status: LeadStatus
  /** Valor do input datetime-local (fuso local). */
  occurredAtLocal: string
  note: string
  /** Próximo passo (opcional). Opcional no tipo: rascunhos salvos antes não têm o campo. */
  nextStep?: string
}

interface LeadEventFormProps {
  phone: string
  draft: LeadEventDraft
  onChange: (draft: LeadEventDraft) => void
  onCancel: () => void
  onSubmit: (input: RegisterLeadEventInput) => Promise<unknown>
  onSaved: () => void
}

export function LeadEventForm({ phone, draft, onChange, onCancel, onSubmit, onSaved }: LeadEventFormProps) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const idBase = `ev-${phone}`

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    const when = new Date(draft.occurredAtLocal)
    if (!draft.occurredAtLocal || Number.isNaN(when.getTime())) {
      setError('Informe a data e a hora do contato.')
      return
    }
    setSaving(true)
    try {
      const note = draft.note.trim()
      const nextStep = (draft.nextStep ?? '').trim()
      await onSubmit({
        lead_phone: phone,
        status: draft.status,
        occurred_at: when.toISOString(),
        ...(note ? { note } : {}),
        ...(nextStep ? { next_step: nextStep } : {}),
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
        Registrar contato
      </p>
      <label style={labelStyle} htmlFor={`${idBase}-status`}>
        Status
        <select
          id={`${idBase}-status`}
          style={inputStyle}
          value={draft.status}
          onChange={(e) => onChange({ ...draft, status: e.target.value as LeadStatus })}
        >
          {LEAD_STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label style={labelStyle} htmlFor={`${idBase}-when`}>
        Data e hora
        <input
          id={`${idBase}-when`}
          type="datetime-local"
          style={inputStyle}
          value={draft.occurredAtLocal}
          onChange={(e) => onChange({ ...draft, occurredAtLocal: e.target.value })}
          required
        />
      </label>
      <label style={labelStyle} htmlFor={`${idBase}-note`}>
        Observação (opcional)
        <textarea
          id={`${idBase}-note`}
          style={{ ...inputStyle, minHeight: 80, resize: 'vertical' }}
          maxLength={LEAD_NOTE_MAX}
          value={draft.note}
          placeholder="Ex.: quer 2 quartos com vaga, visita sábado 10h"
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
        />
        <span className="self-end text-xs" style={{ color: 'var(--geist-foreground-tertiary)' }}>
          {draft.note.length}/{LEAD_NOTE_MAX}
        </span>
      </label>
      <label style={labelStyle} htmlFor={`${idBase}-next`}>
        Próximo passo (opcional)
        <input
          id={`${idBase}-next`}
          type="text"
          style={inputStyle}
          maxLength={LEAD_NEXT_STEP_MAX}
          value={draft.nextStep ?? ''}
          placeholder="Ex.: ligar quinta 18h para confirmar a visita"
          onChange={(e) => onChange({ ...draft, nextStep: e.target.value })}
        />
        <span className="self-end text-xs" style={{ color: 'var(--geist-foreground-tertiary)' }}>
          {(draft.nextStep ?? '').length}/{LEAD_NEXT_STEP_MAX}
        </span>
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
          Salvar registro
        </button>
        <button type="button" onClick={onCancel} disabled={saving} style={secondaryButtonStyle}>
          Cancelar
        </button>
      </div>
    </form>
  )
}
