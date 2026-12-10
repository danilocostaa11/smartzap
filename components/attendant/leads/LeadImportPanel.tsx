'use client'

/**
 * Importar JSON do gerador (só admin): lê o arquivo, valida o JSON no cliente,
 * envia como veio e mostra o resumo devolvido pela API.
 */
import { useRef, useState } from 'react'
import { Loader2, Upload, X } from 'lucide-react'
import type { LeadImportResult } from '@/lib/leads/constants'
import { errorBoxStyle, errorMessage, primaryButtonStyle, secondaryButtonStyle } from './lead-ui'

const MAX_ERRORS_SHOWN = 20

interface LeadImportPanelProps {
  onImport: (jsonText: string) => Promise<LeadImportResult>
  onClose: () => void
}

export function LeadImportPanel({ onImport, onClose }: LeadImportPanelProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<LeadImportResult | null>(null)

  const handleImport = async () => {
    if (!file) return
    setError(null)
    setResult(null)
    setBusy(true)
    try {
      const text = await file.text()
      try {
        JSON.parse(text)
      } catch {
        setError('O arquivo não é um JSON válido.')
        return
      }
      setResult(await onImport(text))
      setFile(null)
      if (inputRef.current) inputRef.current.value = ''
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="mb-3 flex flex-col gap-3 rounded-xl p-3"
      style={{ backgroundColor: 'var(--geist-component-bg)', border: '1px solid var(--geist-border)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold" style={{ color: 'var(--geist-foreground)' }}>
          Importar JSON
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Fechar importação"
          className="flex items-center justify-center rounded-lg"
          style={{ width: 40, height: 40, color: 'var(--geist-foreground-secondary)' }}
        >
          <X size={20} />
        </button>
      </div>
      <p className="text-sm" style={{ color: 'var(--geist-foreground-secondary)' }}>
        Envie o arquivo .json gerado para o painel. Leads existentes são atualizados e registros novos entram no
        histórico.
      </p>
      <input
        ref={inputRef}
        type="file"
        accept=".json,application/json"
        onChange={(e) => {
          setFile(e.target.files?.[0] ?? null)
          setError(null)
        }}
        className="w-full text-sm"
        style={{ ...secondaryButtonStyle, fontSize: 16, padding: 8 }}
      />
      <button
        type="button"
        onClick={handleImport}
        disabled={!file || busy}
        className="flex items-center justify-center gap-2 disabled:opacity-50"
        style={primaryButtonStyle}
      >
        {busy ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
        Importar
      </button>
      {error && (
        <p role="alert" style={errorBoxStyle}>
          {error}
        </p>
      )}
      {result && (
        <div className="flex flex-col gap-2 text-sm" style={{ color: 'var(--geist-foreground)' }}>
          <p className="font-semibold">Importação concluída</p>
          <ul className="grid grid-cols-2 gap-1.5">
            <li>Criados: {result.criados}</li>
            <li>Atualizados: {result.atualizados}</li>
            <li>Eventos novos: {result.eventos_novos}</li>
            <li>Ignorados: {result.ignorados}</li>
          </ul>
          {result.erros.length > 0 && (
            <div style={errorBoxStyle}>
              <p className="font-semibold">
                {result.erros.length} erro(s)
                {result.erros.length > MAX_ERRORS_SHOWN ? ` (mostrando ${MAX_ERRORS_SHOWN})` : ''}:
              </p>
              <ul className="mt-1 flex flex-col gap-0.5">
                {result.erros.slice(0, MAX_ERRORS_SHOWN).map((e, i) => (
                  <li key={`${e.linha}-${i}`} className="break-words">
                    Linha {e.linha}: {e.erro}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
