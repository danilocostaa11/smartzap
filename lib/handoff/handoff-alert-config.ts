/**
 * Configuração do alerta de handoff (IA → atendimento humano).
 *
 * Arquivo leve (sem dependências de rede/banco) para poder ser importado pelo
 * webhook de mensagens recebidas sem custo extra.
 *
 * Todas as variáveis são opcionais; sem `HANDOFF_ALERT_ENABLED=true` nada acontece.
 * - HANDOFF_ALERT_ENABLED            → `true` liga tudo (chave geral)
 * - HANDOFF_ALERT_WHATSAPP_TO        → número do dono (só dígitos, com DDI); sem ele, pula o WhatsApp
 * - HANDOFF_ALERT_APP_URL            → URL base do painel, para o link `/inbox/<conversationId>`
 * - HANDOFF_ALERT_LABEL              → nome da operação no aviso (padrão `Terranoá`)
 * - HANDOFF_ALERT_TEMPLATE_ENABLED   → habilita template para janela fechada/incerta e fallback 131047
 * - HANDOFF_ALERT_TEMPLATE_NAME      → nome do template (padrão `axion_aviso_handoff_v1`)
 * - HANDOFF_ALERT_TEMPLATE_LANG      → idioma do template (padrão `pt_BR`)
 * - HANDOFF_ALERT_WINDOW_HOURS       → janela conservadora em horas (padrão 23)
 * - OPENBOT_HANDOFF_WEBHOOK_URL      → URL do webhook do OpenBot
 * - OPENBOT_HANDOFF_WEBHOOK_SECRET   → segredo do HMAC; sem URL + segredo, pula o webhook
 */

export const DEFAULT_HANDOFF_ALERT_LABEL = 'Terranoá'

export interface HandoffAlertConfig {
  enabled: boolean
  /** Número do dono, só dígitos (com DDI). null = WhatsApp desligado. */
  ownerPhone: string | null
  /** URL base do painel, sem barra final. null = sem link. */
  appUrl: string | null
  label: string
  webhookUrl: string | null
  webhookSecret: string | null
  templateEnabled: boolean
  templateName: string
  templateLanguage: string
  windowHours: number
}

function readEnv(name: string): string | null {
  const value = process.env[name]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Lê a configuração a cada chamada (permite trocar env sem redeploy em testes). */
export function getHandoffAlertConfig(): HandoffAlertConfig {
  const enabled = (readEnv('HANDOFF_ALERT_ENABLED') || '').toLowerCase() === 'true'
  const ownerDigits = (readEnv('HANDOFF_ALERT_WHATSAPP_TO') || '').replace(/\D/g, '')
  const appUrl = readEnv('HANDOFF_ALERT_APP_URL')

  return {
    enabled,
    ownerPhone: ownerDigits.length >= 8 ? ownerDigits : null,
    appUrl: appUrl ? appUrl.replace(/\/+$/, '') : null,
    label: readEnv('HANDOFF_ALERT_LABEL') || DEFAULT_HANDOFF_ALERT_LABEL,
    webhookUrl: readEnv('OPENBOT_HANDOFF_WEBHOOK_URL'),
    webhookSecret: readEnv('OPENBOT_HANDOFF_WEBHOOK_SECRET'),
    templateEnabled: (readEnv('HANDOFF_ALERT_TEMPLATE_ENABLED') || '').toLowerCase() === 'true',
    templateName: readEnv('HANDOFF_ALERT_TEMPLATE_NAME') || 'axion_aviso_handoff_v1',
    templateLanguage: readEnv('HANDOFF_ALERT_TEMPLATE_LANG') || 'pt_BR',
    windowHours: parseWindowHours(readEnv('HANDOFF_ALERT_WINDOW_HOURS')),
  }
}

function parseWindowHours(value: string | null): number {
  if (!value) return 23
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 24 ? parsed : 23
}

export function isHandoffAlertEnabled(): boolean {
  return getHandoffAlertConfig().enabled
}

/**
 * Forma canônica de um telefone para comparação: só dígitos e, para celular
 * brasileiro sem o nono dígito (55 + DDD + 8 dígitos começando com 6-9), insere o 9.
 * A Meta às vezes entrega o `from` de números BR antigos sem o nono dígito.
 */
export function canonicalPhoneDigits(phone: string | null | undefined): string {
  const digits = String(phone || '').replace(/\D/g, '')
  if (digits.length === 12 && digits.startsWith('55') && /[6-9]/.test(digits[4])) {
    return `${digits.slice(0, 4)}9${digits.slice(4)}`
  }
  return digits
}

/**
 * true quando o alerta está ligado e `phone` é o número do dono
 * (`HANDOFF_ALERT_WHATSAPP_TO`). Usado para impedir que mensagens do dono
 * acionem a IA/automações.
 */
export function isHandoffAlertOwnerPhone(phone: string | null | undefined): boolean {
  const config = getHandoffAlertConfig()
  if (!config.enabled || !config.ownerPhone) return false
  const candidate = canonicalPhoneDigits(phone)
  if (!candidate) return false
  return candidate === canonicalPhoneDigits(config.ownerPhone)
}
