/**
 * Estilos compartilhados do painel de leads (variáveis --geist-* do layout /atendimento).
 * Mobile-first: botões >= 40 px de altura, inputs com 16 px (evita zoom no iOS).
 */
import type { CSSProperties } from 'react'

export const WHATSAPP_BUTTON_GREEN = '#16a34a'

export const inputStyle: CSSProperties = {
  width: '100%',
  minHeight: 44,
  fontSize: 16,
  padding: '8px 12px',
  borderRadius: 10,
  border: '1px solid var(--geist-border)',
  backgroundColor: 'var(--geist-background)',
  color: 'var(--geist-foreground)',
}

export const labelStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  fontSize: 14,
  color: 'var(--geist-foreground-secondary)',
}

export const secondaryButtonStyle: CSSProperties = {
  minHeight: 40,
  padding: '8px 14px',
  borderRadius: 10,
  border: '1px solid var(--geist-border)',
  backgroundColor: 'var(--geist-component-bg)',
  color: 'var(--geist-foreground)',
  fontSize: 14,
  fontWeight: 500,
}

export const primaryButtonStyle: CSSProperties = {
  minHeight: 44,
  padding: '10px 16px',
  borderRadius: 10,
  border: 'none',
  backgroundColor: 'var(--geist-accent)',
  color: 'var(--geist-accent-foreground)',
  fontSize: 15,
  fontWeight: 600,
}

export const errorBoxStyle: CSSProperties = {
  fontSize: 14,
  padding: '8px 10px',
  borderRadius: 8,
  backgroundColor: 'var(--geist-error-light)',
  color: 'var(--geist-red)',
}

/** Mensagem de erro amigável a partir de qualquer erro (LeadApiError ou não). */
export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return 'Erro inesperado. Tente de novo.'
}
