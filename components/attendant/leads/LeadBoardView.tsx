'use client'

/**
 * Painel de leads (mobile-first). Recebe o controller `useLeadBoard` e cuida do estado de UI:
 * filtro, busca, rascunhos dos formulários (por telefone: sobrevivem à atualização automática,
 * ao recarregar a aba e ao filtro — card com rascunho aberto continua na lista) e avisos de
 * salvamento/atualização.
 */
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { AlertCircle, CloudOff, Loader2, Moon, RefreshCw, Search, Sun, Upload, X } from 'lucide-react'
import { useTheme } from '@/app/atendimento/layout'
import type { useLeadBoard } from '@/hooks/useLeadBoard'
import { LEAD_STATUSES, type LeadItem } from '@/lib/leads/constants'
import { LeadApiError, type PatchLeadPayload, type RegisterLeadEventInput } from '@/services/leadBoardService'
import {
  buildLeadChips,
  computeLeadCounters,
  filterLeads,
  formatShortDateTime,
  toLocalInputValue,
  type LeadFilter,
} from './lead-board-filters'
import { LeadCard } from './LeadCard'
import type { LeadEventDraft } from './LeadEventForm'
import type { LeadEditDraft } from './LeadEditForm'
import { LeadImportPanel } from './LeadImportPanel'
import { errorBoxStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle } from './lead-ui'
import { LEAD_BOARD_REFRESH_MS } from '@/hooks/useLeadBoard'
import { describeSaveState, describeSyncState } from './lead-sync-status'

const DRAFTS_STORAGE_KEY = 'lead-board-drafts-v1'

interface StoredDrafts {
  event: Record<string, LeadEventDraft>
  edit: Record<string, LeadEditDraft>
}

/** Rascunhos da aba (sessionStorage: some ao fechar a aba; não vai para o servidor). */
function loadDrafts(): StoredDrafts {
  try {
    const raw = window.sessionStorage.getItem(DRAFTS_STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<StoredDrafts>) : null
    return { event: parsed?.event ?? {}, edit: parsed?.edit ?? {} }
  } catch {
    return { event: {}, edit: {} }
  }
}

function saveDrafts(drafts: StoredDrafts) {
  try {
    if (!Object.keys(drafts.event).length && !Object.keys(drafts.edit).length) {
      window.sessionStorage.removeItem(DRAFTS_STORAGE_KEY)
    } else {
      window.sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(drafts))
    }
  } catch {
    // sessionStorage indisponível (modo privado): rascunho fica só na memória
  }
}

/** Quantos cards renderizar por vez (listas com centenas de leads). */
const PAGE_SIZE = 60

type LeadBoardController = ReturnType<typeof useLeadBoard>

/** Relógio para datas relativas ("há 5 min"), atualizado a cada minuto. */
function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(id)
  }, [intervalMs])
  return now
}

export function LeadBoardCenter({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-6 text-center">{children}</div>
  )
}

export function LeadBoardLoading() {
  return (
    <LeadBoardCenter>
      <Loader2 className="h-8 w-8 animate-spin" style={{ color: 'var(--geist-foreground-tertiary)' }} />
      <p className="text-sm" style={{ color: 'var(--geist-foreground-secondary)' }}>
        Carregando painel…
      </p>
    </LeadBoardCenter>
  )
}

export function LeadBoardInvalidLink() {
  return (
    <LeadBoardCenter>
      <AlertCircle className="h-10 w-10" style={{ color: 'var(--geist-red)' }} />
      <h1 className="text-lg font-semibold" style={{ color: 'var(--geist-foreground)' }}>
        Link inválido ou expirado
      </h1>
      <p className="text-sm" style={{ color: 'var(--geist-foreground-secondary)' }}>
        Peça um novo link a quem administra o painel.
      </p>
    </LeadBoardCenter>
  )
}

function LeadBoardLoginRequired() {
  return (
    <LeadBoardCenter>
      <AlertCircle className="h-10 w-10" style={{ color: 'var(--geist-amber)' }} />
      <h1 className="text-lg font-semibold" style={{ color: 'var(--geist-foreground)' }}>
        Faça login no SmartZap para ver o painel
      </h1>
      <Link
        href="/login?redirect=/atendimento/leads"
        className="flex items-center justify-center"
        style={{ ...primaryButtonStyle, textDecoration: 'none' }}
      >
        Entrar
      </Link>
    </LeadBoardCenter>
  )
}

interface LeadBoardViewProps {
  board: LeadBoardController
  /** true quando o acesso é por link de atendente (?token=). */
  viaToken: boolean
}

export function LeadBoardView({ board, viaToken }: LeadBoardViewProps) {
  const { query, registerEvent, patchLead, importJson, online, save, dismissSaveError } = board
  const data = query.data
  const { resolvedTheme, setTheme } = useTheme()
  const now = useNow()
  const clock = useNow(5_000)

  const [filter, setFilter] = useState<LeadFilter>('all')
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [eventDrafts, setEventDrafts] = useState<Record<string, LeadEventDraft>>({})
  const [editDrafts, setEditDrafts] = useState<Record<string, LeadEditDraft>>({})
  const draftsLoaded = useRef(false)

  // Rascunhos: restaura ao montar e grava a cada mudança.
  useEffect(() => {
    const stored = loadDrafts()
    setEventDrafts(stored.event)
    setEditDrafts(stored.edit)
    draftsLoaded.current = true
  }, [])
  useEffect(() => {
    if (draftsLoaded.current) saveDrafts({ event: eventDrafts, edit: editDrafts })
  }, [eventDrafts, editDrafts])
  const [importOpen, setImportOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const noticeTimer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
    },
    []
  )

  const leads = useMemo(() => data?.leads ?? [], [data])
  const adminName = data?.config.nome_admin ?? ''
  const canEdit = Boolean(data?.viewer.canEdit)

  const counters = useMemo(() => computeLeadCounters(leads), [leads])
  const chips = useMemo(() => (data ? buildLeadChips(data.config, canEdit) : []), [data, canEdit])
  const hiddenCount = useMemo(() => leads.filter((l) => l.oculto).length, [leads])
  const filtered = useMemo(() => {
    const base = filterLeads(leads, canEdit ? filter : filter === 'ocultos' ? 'all' : filter, deferredSearch, adminName)
    // Card com formulário aberto nunca some (ex.: outra pessoa registrou e o lead saiu do filtro).
    const shown = new Set(base.map((l) => l.phone))
    const pinned = leads.filter(
      (l) => !shown.has(l.phone) && (eventDrafts[l.phone] || (canEdit && editDrafts[l.phone]))
    )
    return pinned.length ? [...pinned, ...base] : base
  }, [leads, filter, canEdit, deferredSearch, adminName, eventDrafts, editDrafts])
  const visible = filtered.slice(0, visibleCount)

  const showNotice = (message: string) => {
    setNotice(message)
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(null), 3500)
  }

  const handleOpenEvent = (phone: string) => {
    setEventDrafts((prev) => ({
      ...prev,
      [phone]: { status: LEAD_STATUSES[0], occurredAtLocal: toLocalInputValue(new Date()), note: '', nextStep: '' },
    }))
  }
  const handleEventDraftChange = (phone: string, draft: LeadEventDraft | null) => {
    setEventDrafts((prev) => {
      const next = { ...prev }
      if (draft) next[phone] = draft
      else delete next[phone]
      return next
    })
  }
  const handleOpenEdit = (lead: LeadItem) => {
    setEditDrafts((prev) => ({
      ...prev,
      [lead.phone]: (() => {
        const fields = {
          nome: lead.nome,
          prioridade: lead.prioridade,
          pedido: lead.pedido,
          texto_pronto: lead.texto_modelo,
        }
        return { ...fields, initial: { ...fields }, versao: lead.versao, conflict: null }
      })(),
    }))
  }
  const handleEditDraftChange = (phone: string, draft: LeadEditDraft | null) => {
    setEditDrafts((prev) => {
      const next = { ...prev }
      if (draft) next[phone] = draft
      else delete next[phone]
      return next
    })
  }
  const handleRegister = (input: RegisterLeadEventInput) => registerEvent.mutateAsync(input)
  const handlePatch = (phone: string, payload: PatchLeadPayload) => patchLead.mutateAsync({ phone, payload })
  const handleImport = (jsonText: string) => importJson.mutateAsync(jsonText)

  // ---- Estados de carregamento / erro (sem dados) ----
  if (!data) {
    if (query.isError) {
      const status = query.error instanceof LeadApiError ? query.error.status : 0
      if (status === 401 || status === 403) {
        return viaToken ? <LeadBoardInvalidLink /> : <LeadBoardLoginRequired />
      }
      return (
        <LeadBoardCenter>
          <AlertCircle className="h-10 w-10" style={{ color: 'var(--geist-red)' }} />
          <p className="text-base" style={{ color: 'var(--geist-foreground)' }}>
            Não foi possível carregar o painel.
          </p>
          <button
            type="button"
            onClick={() => query.refetch()}
            disabled={query.isFetching}
            className="flex items-center gap-2 disabled:opacity-60"
            style={primaryButtonStyle}
          >
            {query.isFetching ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
            Tentar de novo
          </button>
        </LeadBoardCenter>
      )
    }
    return <LeadBoardLoading />
  }

  const { config, viewer } = data
  const sync = describeSyncState({
    online,
    isError: query.isError,
    lastSuccessAt: query.dataUpdatedAt,
    now: clock,
    refreshMs: LEAD_BOARD_REFRESH_MS,
  })
  const saveInfo = describeSaveState(save)
  const iconButton: React.CSSProperties = {
    width: 44,
    height: 44,
    borderRadius: 10,
    border: '1px solid var(--geist-border)',
    backgroundColor: 'var(--geist-component-bg)',
    color: 'var(--geist-foreground-secondary)',
  }

  const counterCards: Array<{ label: string; value: number; tone?: string }> = [
    { label: 'Total', value: counters.total },
    { label: 'Pediram corretor, sem atendimento', value: counters.corretorSemAtendimento, tone: '#b42318' },
    { label: 'Sem atendimento', value: counters.semAtendimento },
    { label: 'Já atendidos', value: counters.atendidos, tone: 'var(--geist-green)' },
  ]

  return (
    <div className="mx-auto w-full max-w-2xl overflow-x-hidden px-3 pt-4 pb-10">
      {/* Topo */}
      <header className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-xl font-bold break-words" style={{ color: 'var(--geist-foreground)' }}>
            {config.titulo}
          </h1>
          <p className="text-sm" style={{ color: 'var(--geist-foreground-secondary)' }}>
            Você: <strong>{viewer.name}</strong>
          </p>
          <p
            className="text-sm"
            role="status"
            style={{ color: sync.stale ? 'var(--geist-red)' : 'var(--geist-foreground-tertiary)' }}
          >
            {sync.label || `Atualizado ${formatShortDateTime(data.generated_at)}`}
            {saveInfo.tone === 'saving' || saveInfo.tone === 'saved' ? ` · ${saveInfo.label}` : ''}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            onClick={() => query.refetch()}
            disabled={query.isFetching}
            aria-label="Atualizar"
            title="Atualizar"
            className="flex items-center justify-center disabled:opacity-60"
            style={iconButton}
          >
            <RefreshCw size={18} className={query.isFetching ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
            aria-label={resolvedTheme === 'dark' ? 'Modo claro' : 'Modo escuro'}
            title={resolvedTheme === 'dark' ? 'Modo claro' : 'Modo escuro'}
            className="flex items-center justify-center"
            style={iconButton}
          >
            {resolvedTheme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </div>
      </header>

      {sync.stale && (
        <div role="alert" className="mb-3 flex items-start gap-2" style={errorBoxStyle}>
          <CloudOff size={18} className="mt-0.5 shrink-0" />
          <span>
            {sync.label}. O que aparece aqui pode estar desatualizado; o que você está digitando continua no
            formulário.
          </span>
        </div>
      )}
      {saveInfo.tone === 'error' && (
        <div role="alert" className="mb-3 flex items-start justify-between gap-2" style={errorBoxStyle}>
          <span>{saveInfo.label}</span>
          <button type="button" onClick={dismissSaveError} aria-label="Fechar aviso" className="shrink-0">
            <X size={16} />
          </button>
        </div>
      )}

      {canEdit && !importOpen && (
        <button
          type="button"
          onClick={() => setImportOpen(true)}
          className="mb-3 flex w-full items-center justify-center gap-2"
          style={secondaryButtonStyle}
        >
          <Upload size={16} />
          Importar JSON
        </button>
      )}
      {canEdit && importOpen && (
        <LeadImportPanel onImport={handleImport} onClose={() => setImportOpen(false)} />
      )}

      {/* Contadores */}
      <section className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Resumo">
        {counterCards.map((c) => (
          <div
            key={c.label}
            className="rounded-xl px-3 py-2"
            style={{ backgroundColor: 'var(--geist-component-bg)', border: '1px solid var(--geist-border)' }}
          >
            <div className="text-xl font-bold" style={{ color: c.tone ?? 'var(--geist-foreground)' }}>
              {c.value}
            </div>
            <div className="text-sm leading-tight" style={{ color: 'var(--geist-foreground-secondary)' }}>
              {c.label}
            </div>
          </div>
        ))}
      </section>

      {/* Busca + chips (fixos no topo ao rolar) */}
      <div
        className="sticky top-0 z-10 -mx-3 mb-3 px-3 pt-2 pb-2"
        style={{ backgroundColor: 'var(--geist-background)', borderBottom: '1px solid var(--geist-border)' }}
      >
        <label className="relative block">
          <span className="sr-only">Buscar leads</span>
          <Search
            size={18}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
            style={{ color: 'var(--geist-foreground-tertiary)' }}
          />
          <input
            type="search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setVisibleCount(PAGE_SIZE)
            }}
            placeholder="Buscar nome, telefone, pedido ou corretor"
            style={{ ...inputStyle, paddingLeft: 38, backgroundColor: 'var(--geist-component-bg)' }}
          />
        </label>
        <div className="scrollbar-hide -mx-3 mt-2 flex gap-2 overflow-x-auto px-3 pb-1" role="tablist">
          {chips.map((chip) => {
            const active = chip.id === filter
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setFilter(chip.id)
                  setVisibleCount(PAGE_SIZE)
                }}
                className="shrink-0 rounded-full px-3.5 text-sm whitespace-nowrap"
                style={{
                  minHeight: 40,
                  border: `1px solid ${active ? 'var(--geist-foreground)' : 'var(--geist-border)'}`,
                  backgroundColor: active ? 'var(--geist-foreground)' : 'var(--geist-component-bg)',
                  color: active ? 'var(--geist-background)' : 'var(--geist-foreground)',
                  fontWeight: active ? 600 : 500,
                }}
              >
                {chip.label}
                {chip.id === 'ocultos' && hiddenCount > 0 ? ` (${hiddenCount})` : ''}
              </button>
            )
          })}
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className="fixed inset-x-3 bottom-4 z-20 mx-auto max-w-md rounded-xl px-4 py-3 text-center text-sm font-medium shadow-lg"
          style={{ backgroundColor: 'var(--geist-foreground)', color: 'var(--geist-background)' }}
        >
          {notice}
        </div>
      )}

      {/* Lista */}
      <p className="mb-2 text-sm" style={{ color: 'var(--geist-foreground-tertiary)' }}>
        {filtered.length} {filtered.length === 1 ? 'lead' : 'leads'}
      </p>
      {filtered.length === 0 ? (
        <div
          className="rounded-xl p-6 text-center text-base"
          style={{
            backgroundColor: 'var(--geist-component-bg)',
            border: '1px solid var(--geist-border)',
            color: 'var(--geist-foreground-secondary)',
          }}
        >
          Nenhum lead neste filtro
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {visible.map((lead) => (
            <LeadCard
              key={lead.phone}
              lead={lead}
              viewerName={viewer.name}
              adminName={adminName}
              prioridades={config.prioridades}
              canEdit={canEdit}
              now={now}
              eventDraft={eventDrafts[lead.phone]}
              editDraft={canEdit ? editDrafts[lead.phone] : undefined}
              onOpenEvent={handleOpenEvent}
              onEventDraftChange={handleEventDraftChange}
              onOpenEdit={handleOpenEdit}
              onEditDraftChange={handleEditDraftChange}
              onRegisterEvent={handleRegister}
              onPatchLead={handlePatch}
              onNotice={showNotice}
            />
          ))}
          {filtered.length > visible.length && (
            <button
              type="button"
              onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}
              style={secondaryButtonStyle}
            >
              Mostrar mais ({filtered.length - visible.length} restantes)
            </button>
          )}
        </div>
      )}

      {config.nota && (
        <footer
          className="mt-6 text-sm break-words"
          style={{ color: 'var(--geist-foreground-tertiary)', whiteSpace: 'pre-wrap' }}
        >
          {config.nota}
        </footer>
      )}
    </div>
  )
}
