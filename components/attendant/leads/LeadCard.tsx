'use client'

/**
 * Card de um lead: dados, texto pronto, atalhos do WhatsApp, último registro,
 * histórico e formulários inline (registrar contato; editar — só admin).
 */
import { useState } from 'react'
import { Check, ChevronDown, ChevronUp, Copy, Eye, EyeOff, Loader2, MessageCircle, Pencil, Plus } from 'lucide-react'
import { fillLeadText, formatLeadPhone, type LeadChange, type LeadEvent, type LeadItem } from '@/lib/leads/constants'
import type { PatchLeadPayload, RegisterLeadEventInput } from '@/services/leadBoardService'
import {
  PRIORITY_COLORS,
  buildLeadHistory,
  describeChange,
  eventAuthorName,
  formatHistoryDateTime,
  formatRelativeTime,
  isLeadDone,
  priorityTone,
} from './lead-board-filters'
import { LeadEventForm, type LeadEventDraft } from './LeadEventForm'
import { LeadEditForm, type LeadEditDraft } from './LeadEditForm'
import { WHATSAPP_BUTTON_GREEN, errorBoxStyle, errorMessage, secondaryButtonStyle } from './lead-ui'

/** Copia texto com fallback para navegadores sem Clipboard API (ou fora de HTTPS). */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // cai no fallback
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

function EventLine({ event, adminName }: { event: LeadEvent; adminName: string }) {
  return (
    <span>
      <strong>{event.status}</strong>
      {' · '}
      {eventAuthorName(event, adminName)}
      {' · '}
      <time dateTime={event.occurred_at}>{formatHistoryDateTime(event.occurred_at)}</time>
      {event.note ? (
        <>
          {' · '}
          <span style={{ whiteSpace: 'pre-wrap' }}>{event.note}</span>
        </>
      ) : null}
      {event.next_step ? (
        <span className="block" style={{ whiteSpace: 'pre-wrap' }}>
          <strong>Próximo passo:</strong> {event.next_step}
        </span>
      ) : null}
    </span>
  )
}

/** Linha da trilha: "Prioridade: Mornos → Quentes · autor · data/hora". */
function ChangeLine({
  change,
  adminName,
  prioridades,
}: {
  change: LeadChange
  adminName: string
  prioridades: Record<string, string>
}) {
  return (
    <span>
      <span style={{ whiteSpace: 'pre-wrap' }}>{describeChange(change, prioridades)}</span>
      {' · '}
      {eventAuthorName(change, adminName)}
      {' · '}
      <time dateTime={change.changed_at}>{formatHistoryDateTime(change.changed_at)}</time>
    </span>
  )
}

export interface LeadCardProps {
  lead: LeadItem
  viewerName: string
  adminName: string
  prioridades: Record<string, string>
  canEdit: boolean
  now: number
  eventDraft: LeadEventDraft | undefined
  editDraft: LeadEditDraft | undefined
  onOpenEvent: (phone: string) => void
  onEventDraftChange: (phone: string, draft: LeadEventDraft | null) => void
  onOpenEdit: (lead: LeadItem) => void
  onEditDraftChange: (phone: string, draft: LeadEditDraft | null) => void
  onRegisterEvent: (input: RegisterLeadEventInput) => Promise<unknown>
  onPatchLead: (phone: string, payload: PatchLeadPayload) => Promise<unknown>
  onNotice: (message: string) => void
}

export function LeadCard({
  lead,
  viewerName,
  adminName,
  prioridades,
  canEdit,
  now,
  eventDraft,
  editDraft,
  onOpenEvent,
  onEventDraftChange,
  onOpenEdit,
  onEditDraftChange,
  onRegisterEvent,
  onPatchLead,
  onNotice,
}: LeadCardProps) {
  const [historyOpen, setHistoryOpen] = useState(false)
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const [toggling, setToggling] = useState(false)
  const [toggleError, setToggleError] = useState<string | null>(null)

  const tone = priorityTone(lead.prioridade)
  const color = PRIORITY_COLORS[tone]
  const done = isLeadDone(lead)
  const text = fillLeadText(lead.texto_pronto || '', viewerName)
  const phoneLabel = formatLeadPhone(lead.phone)
  const lastEvent = lead.eventos[0]
  const history = buildLeadHistory(lead)
  const waBase = `https://wa.me/${encodeURIComponent(lead.phone)}`

  const handleCopy = async () => {
    const ok = await copyText(text)
    setCopied(ok ? 'ok' : 'fail')
    window.setTimeout(() => setCopied(null), 1800)
  }

  const handleToggleHidden = async () => {
    setToggling(true)
    setToggleError(null)
    try {
      await onPatchLead(lead.phone, { oculto: !lead.oculto, versao: lead.versao })
      onNotice(lead.oculto ? 'Lead voltou a aparecer no painel.' : 'Lead ocultado.')
    } catch (err) {
      setToggleError(errorMessage(err))
    } finally {
      setToggling(false)
    }
  }

  return (
    <article
      className="rounded-xl p-3"
      style={{
        backgroundColor: 'var(--geist-component-bg)',
        border: '1px solid var(--geist-border)',
        borderLeft: `5px solid ${color}`,
        opacity: done && !eventDraft && !editDraft ? 0.6 : 1,
      }}
    >
      {/* Cabeçalho */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-bold break-words" style={{ color: 'var(--geist-foreground)' }}>
            {lead.nome || phoneLabel}
          </h2>
          <p className="text-sm" style={{ color: 'var(--geist-foreground-secondary)' }}>
            {phoneLabel}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span
            className="rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap"
            style={{ backgroundColor: color, color: '#ffffff' }}
          >
            {Object.hasOwn(prioridades, lead.prioridade) ? prioridades[lead.prioridade] : lead.prioridade}
          </span>
          {lead.origem === 'inbox' && (
            <span
              className="rounded-full px-2 py-0.5 text-xs"
              style={{ border: '1px solid var(--geist-border)', color: 'var(--geist-foreground-tertiary)' }}
              title="Lead vindo das conversas do WhatsApp"
            >
              inbox
            </span>
          )}
          {lead.oculto && (
            <span
              className="rounded-full px-2 py-0.5 text-xs"
              style={{ backgroundColor: 'var(--geist-amber-light)', color: 'var(--geist-amber-dark)' }}
            >
              oculto
            </span>
          )}
        </div>
      </div>

      {lead.pedido && (
        <p className="mt-2 text-[15px] break-words" style={{ color: 'var(--geist-foreground)' }}>
          {lead.pedido}
        </p>
      )}
      {(lead.ultima || lead.ultima_at) && (
        <p className="mt-1 text-sm break-words" style={{ color: 'var(--geist-foreground-tertiary)' }}>
          Última: {lead.ultima || '—'}
          {lead.ultima_at ? ` · ${formatRelativeTime(lead.ultima_at, now)}` : ''}
        </p>
      )}

      {/* Texto pronto */}
      {text && (
        <div
          className="mt-2 rounded-lg p-2.5 text-sm break-words"
          style={{
            whiteSpace: 'pre-wrap',
            backgroundColor: 'var(--geist-background-secondary)',
            border: '1px solid var(--geist-border)',
            color: 'var(--geist-foreground)',
          }}
        >
          {text}
        </div>
      )}

      {/* Ações do WhatsApp */}
      <div className="mt-2 flex flex-col gap-2">
        {text && (
          <a
            href={`${waBase}?text=${encodeURIComponent(text)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center gap-2 rounded-[10px] px-4 text-[15px] font-semibold"
            style={{ minHeight: 44, backgroundColor: WHATSAPP_BUTTON_GREEN, color: '#ffffff' }}
          >
            <MessageCircle size={18} />
            Abrir WhatsApp com texto
          </a>
        )}
        <div className="grid grid-cols-2 gap-2">
          <a
            href={waBase}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center"
            style={secondaryButtonStyle}
          >
            Só abrir
          </a>
          <button
            type="button"
            onClick={handleCopy}
            disabled={!text}
            className="flex items-center justify-center gap-1.5 disabled:opacity-50"
            style={secondaryButtonStyle}
          >
            {copied === 'ok' ? <Check size={16} /> : <Copy size={16} />}
            {copied === 'ok' ? 'Copiado!' : copied === 'fail' ? 'Não copiou' : 'Copiar texto'}
          </button>
        </div>
      </div>

      {/* Último registro */}
      <div
        className="mt-3 rounded-lg px-2.5 py-2 text-sm break-words"
        style={{
          backgroundColor: lastEvent ? 'rgba(22,163,74,.12)' : 'var(--geist-background-secondary)',
          color: lastEvent ? 'var(--geist-foreground)' : 'var(--geist-foreground-tertiary)',
        }}
      >
        {lastEvent ? (
          <>
            Último registro: <EventLine event={lastEvent} adminName={adminName} />
          </>
        ) : (
          'Sem atendimento registrado'
        )}
      </div>

      {/* Botões do card */}
      <div className="mt-2 flex flex-wrap gap-2">
        {!eventDraft && (
          <button
            type="button"
            onClick={() => onOpenEvent(lead.phone)}
            className="flex flex-1 items-center justify-center gap-1.5"
            style={{ ...secondaryButtonStyle, fontWeight: 600 }}
          >
            <Plus size={16} />
            Registrar contato
          </button>
        )}
        {canEdit && !editDraft && (
          <button
            type="button"
            onClick={() => onOpenEdit(lead)}
            className="flex items-center justify-center gap-1.5"
            style={secondaryButtonStyle}
          >
            <Pencil size={16} />
            Editar
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            onClick={handleToggleHidden}
            disabled={toggling}
            className="flex items-center justify-center gap-1.5 disabled:opacity-60"
            style={secondaryButtonStyle}
          >
            {toggling ? (
              <Loader2 size={16} className="animate-spin" />
            ) : lead.oculto ? (
              <Eye size={16} />
            ) : (
              <EyeOff size={16} />
            )}
            {lead.oculto ? 'Mostrar' : 'Ocultar'}
          </button>
        )}
      </div>
      {toggleError && (
        <p role="alert" className="mt-2" style={errorBoxStyle}>
          {toggleError}
        </p>
      )}

      {eventDraft && (
        <LeadEventForm
          phone={lead.phone}
          draft={eventDraft}
          onChange={(d) => onEventDraftChange(lead.phone, d)}
          onCancel={() => onEventDraftChange(lead.phone, null)}
          onSubmit={onRegisterEvent}
          onSaved={() => {
            onEventDraftChange(lead.phone, null)
            onNotice(`Contato registrado: ${lead.nome || phoneLabel}`)
          }}
        />
      )}

      {canEdit && editDraft && (
        <LeadEditForm
          phone={lead.phone}
          draft={editDraft}
          prioridades={prioridades}
          onChange={(d) => onEditDraftChange(lead.phone, d)}
          onCancel={() => onEditDraftChange(lead.phone, null)}
          onSubmit={(payload) => onPatchLead(lead.phone, payload)}
          onSaved={() => {
            onEditDraftChange(lead.phone, null)
            onNotice('Lead atualizado.')
          }}
        />
      )}

      {/* Histórico */}
      {history.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            aria-expanded={historyOpen}
            className="flex w-full items-center justify-between text-sm"
            style={{ minHeight: 40, color: 'var(--geist-foreground-secondary)' }}
          >
            Histórico ({history.length})
            {historyOpen ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
          </button>
          {historyOpen && (
            <ol className="flex flex-col gap-1.5">
              {history.map((entry) => (
                <li
                  key={entry.id}
                  className="rounded-lg px-2.5 py-2 text-sm break-words"
                  style={{
                    border: '1px solid var(--geist-border)',
                    color: entry.kind === 'evento' ? 'var(--geist-foreground)' : 'var(--geist-foreground-secondary)',
                    borderStyle: entry.kind === 'evento' ? 'solid' : 'dashed',
                  }}
                >
                  {entry.kind === 'evento' ? (
                    <EventLine event={entry.event} adminName={adminName} />
                  ) : (
                    <ChangeLine change={entry.change} adminName={adminName} prioridades={prioridades} />
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </article>
  )
}
