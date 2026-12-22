/**
 * Transcrição dos áudios que o contato manda no WhatsApp, para a IA do inbox entender.
 *
 * Roda dentro do job /api/ai/respond, depois do debounce e com o lock da conversa, então:
 * - o agrupamento de mensagens continua igual (um burst de áudios e textos = UMA resposta);
 * - o webhook da Meta não fica esperando download nem transcrição.
 *
 * Conversa que a IA não responde (atendimento humano ou automação pausada): a transcrição roda
 * depois da resposta do webhook e só grava no inbox, para o atendente ler. Nada vai ao contato.
 *
 * Fluxo por áudio: media id (tirado da media_url) → Graph API (URL nova + tamanho) →
 * download → OpenRouter /audio/transcriptions → content da mensagem vira a transcrição marcada.
 *
 * Nunca lança: em qualquer falha a mensagem fica como "[audio]" e a IA segue o comportamento
 * de sempre (pede texto). O motivo vai para payload.transcription e nunca para o contato.
 *
 * Serviço e chave: o OpenRouter já configurado no SmartZap (openrouter_api_key). Sem essa chave
 * nada muda. Para desligar: AUDIO_TRANSCRIPTION_ENABLED=false.
 */

import { after } from 'next/server'
import { getAiDirectConfig } from '@/lib/ai/ai-center-config'
import { inboxDb } from '@/lib/inbox/inbox-db'
import { getWhatsAppCredentials } from '@/lib/whatsapp-credentials'
import type { InboxMessage } from '@/types'

/** Prefixo gravado no inbox e lido pela IA: deixa claro que era áudio e que o texto é automático. */
export const AUDIO_TRANSCRIPT_PREFIX = '🎤 [áudio transcrito]'

/** Principal e reserva. A reserva só roda se a principal der erro (não quando vem vazia). */
export const AUDIO_TRANSCRIPTION_MODELS = ['cohere/transcribe-2', 'microsoft/mai-transcribe-2.5'] as const

export const MAX_AUDIO_SECONDS = 5 * 60
export const MAX_AUDIO_BYTES = 5 * 1024 * 1024
/** Áudios por resposta: os mais recentes têm prioridade. */
export const MAX_AUDIOS_PER_RUN = 5

const META_TIMEOUT_MS = 15_000
const TRANSCRIBE_TIMEOUT_MS = 25_000
const GRAPH_BASE = 'https://graph.facebook.com/v24.0'
const TRANSCRIPTIONS_URL = 'https://openrouter.ai/api/v1/audio/transcriptions'

export type AudioFailureReason =
  | 'no-media-id'
  | 'download-failed'
  | 'too-large'
  | 'too-long'
  | 'unsupported-format'
  | 'transcription-failed'
  | 'empty'

class AudioError extends Error {
  constructor(readonly reason: AudioFailureReason, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason)
  }
}

export function isAudioTranscriptionEnabled(): boolean {
  return process.env.AUDIO_TRANSCRIPTION_ENABLED?.trim().toLowerCase() !== 'false'
}

/** Áudio que ainda não passou pela transcrição (com sucesso ou falha: retry do job não paga de novo). */
export function needsTranscription(message: InboxMessage): boolean {
  return message.direction === 'inbound' && message.message_type === 'audio' && !message.payload?.transcription
}

/** A media_url do webhook expira em minutos; o media id (parâmetro mid) serve para pedir outra. */
export function extractMediaId(mediaUrl: string | null | undefined): string | null {
  if (!mediaUrl) return null
  try {
    const mid = new URL(mediaUrl).searchParams.get('mid')
    return mid && /^\d+$/.test(mid) ? mid : null
  } catch {
    return null
  }
}

/** O token da Meta só pode ir para hosts da Meta. */
function isMetaMediaUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url)
    return protocol === 'https:' && (hostname.endsWith('.fbsbx.com') || hostname.endsWith('.fbcdn.net') || hostname.endsWith('.whatsapp.net'))
  } catch {
    return false
  }
}

const FORMAT_BY_MIME: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
}

/**
 * Duração de um OGG/Opus: posição (granule, sempre em 48 kHz) da última página.
 * Retorna null se não for OGG; nesse caso vale só o limite de tamanho.
 */
export function oggDurationSeconds(audio: Buffer): number | null {
  if (audio.length < 14 || audio.toString('latin1', 0, 4) !== 'OggS') return null
  const lastPage = audio.lastIndexOf('OggS', undefined, 'latin1')
  if (lastPage < 0 || lastPage + 14 > audio.length) return null
  const granule = audio.readBigInt64LE(lastPage + 6)
  return granule < BigInt(0) ? null : Number(granule) / 48_000
}

/** Tira marcações de som ("[ruído de fundo]") e devolve '' quando não sobrou fala. */
export function cleanTranscript(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const text = raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return /[\p{L}\p{N}]/u.test(text) ? text : ''
}

/** Abaixo disso, repetir as palavras é conversa normal ("bom dia"), não eco da transcrição. */
const MIN_ECHO_WORDS = 5

/**
 * A transcrição é só para a IA e para o inbox: tira da resposta ao contato o marcador e
 * qualquer repetição literal do que foi transcrito (ignora maiúsculas, pontuação e aspas).
 */
export function removeTranscriptEcho(reply: string, messages: InboxMessage[]): string {
  const transcripts = messages
    .filter((m) => m.direction === 'inbound' && m.content?.startsWith(AUDIO_TRANSCRIPT_PREFIX))
    .map((m) => m.content.slice(AUDIO_TRANSCRIPT_PREFIX.length).match(/[\p{L}\p{N}]+/gu) ?? [])
    .sort((a, b) => b.length - a.length)

  let text = reply
  for (const words of transcripts) {
    if (words.length === 0) continue
    const spoken = words.join('[^\\p{L}\\p{N}]+')
    const marker = '(?:🎤\\s*)?\\[áudio transcrito\\][^\\p{L}\\p{N}]*'
    const echo = words.length >= MIN_ECHO_WORDS ? `(?:${marker})?${spoken}` : `${marker}${spoken}`
    text = text.replace(new RegExp(`["“”'*_]*(?<![\\p{L}\\p{N}])${echo}(?![\\p{L}\\p{N}])[.!?…]*["“”'*_]*`, 'giu'), '')
  }
  text = text.replace(/(?:🎤\s*)?\[áudio transcrito\]:?/giu, '')
  return text === reply ? reply : text.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

async function downloadAudio(mediaId: string, accessToken: string): Promise<{ audio: Buffer; format: string }> {
  const headers = { Authorization: `Bearer ${accessToken}` }

  let meta: { url?: string; mime_type?: string; file_size?: number }
  try {
    const res = await fetch(`${GRAPH_BASE}/${mediaId}`, { headers, signal: AbortSignal.timeout(META_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`metadata HTTP ${res.status}`)
    meta = await res.json()
  } catch (error) {
    throw new AudioError('download-failed', error instanceof Error ? error.message : undefined)
  }

  const format = FORMAT_BY_MIME[(meta.mime_type || '').split(';')[0].trim().toLowerCase()]
  if (!format) throw new AudioError('unsupported-format', meta.mime_type)
  if (Number(meta.file_size) > MAX_AUDIO_BYTES) throw new AudioError('too-large')
  if (!meta.url || !isMetaMediaUrl(meta.url)) throw new AudioError('download-failed', 'unexpected media host')

  let audio: Buffer
  try {
    const res = await fetch(meta.url, { headers, signal: AbortSignal.timeout(META_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`media HTTP ${res.status}`)
    audio = Buffer.from(await res.arrayBuffer())
  } catch (error) {
    throw new AudioError('download-failed', error instanceof Error ? error.message : undefined)
  }

  if (audio.length === 0) throw new AudioError('empty')
  if (audio.length > MAX_AUDIO_BYTES) throw new AudioError('too-large')
  const seconds = oggDurationSeconds(audio)
  if (seconds !== null && seconds > MAX_AUDIO_SECONDS) throw new AudioError('too-long', `${Math.round(seconds)}s`)
  return { audio, format }
}

async function transcribe(audio: Buffer, format: string, apiKey: string): Promise<{ text: string; model: string }> {
  const input_audio = { data: audio.toString('base64'), format }
  let lastError = ''

  for (const model of AUDIO_TRANSCRIPTION_MODELS) {
    try {
      const res = await fetch(TRANSCRIPTIONS_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input_audio, language: 'pt', temperature: 0 }),
        signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = cleanTranscript((await res.json())?.text)
      if (!text) throw new AudioError('empty')
      return { text, model }
    } catch (error) {
      if (error instanceof AudioError) throw error
      lastError = `${model} ${error instanceof Error ? error.message : 'error'}`
      console.warn(`⚠️ [AUDIO] ${lastError}`)
    }
  }
  throw new AudioError('transcription-failed', lastError)
}

async function transcribeMessage(message: InboxMessage, accessToken: string, apiKey: string): Promise<InboxMessage> {
  let updated: InboxMessage
  try {
    const mediaId = extractMediaId(message.media_url)
    if (!mediaId) throw new AudioError('no-media-id')
    const { audio, format } = await downloadAudio(mediaId, accessToken)
    const { text, model } = await transcribe(audio, format, apiKey)
    updated = {
      ...message,
      content: `${AUDIO_TRANSCRIPT_PREFIX} ${text}`,
      payload: { ...message.payload, transcription: { status: 'done', model } },
    }
    console.log(`🎤 [AUDIO] Message ${message.id} transcribed (${model}, ${text.length} chars)`)
  } catch (error) {
    const reason: AudioFailureReason = error instanceof AudioError ? error.reason : 'transcription-failed'
    console.warn(`⚠️ [AUDIO] Message ${message.id} not transcribed:`, error instanceof Error ? error.message : error)
    updated = { ...message, payload: { ...message.payload, transcription: { status: 'failed', reason } } }
  }

  try {
    await inboxDb.updateMessageContent(message.id, { content: updated.content, payload: updated.payload })
  } catch (error) {
    // A IA ainda usa a transcrição desta rodada; só a tela do inbox fica sem ela.
    console.warn(`⚠️ [AUDIO] Failed to save transcription of ${message.id}:`, error instanceof Error ? error.message : error)
  }
  return updated
}

/**
 * Devolve as mensagens na mesma ordem, com os áudios pendentes já transcritos.
 * Sem áudio, desligado ou sem credencial: devolve as mensagens como vieram.
 */
export async function transcribePendingAudios(messages: InboxMessage[]): Promise<InboxMessage[]> {
  const targets = messages.filter(needsTranscription).slice(-MAX_AUDIOS_PER_RUN)
  if (targets.length === 0 || !isAudioTranscriptionEnabled()) return messages

  try {
    const [credentials, ai] = await Promise.all([getWhatsAppCredentials(), getAiDirectConfig()])
    const accessToken = credentials?.accessToken
    const apiKey = ai.openrouterApiKey
    if (!accessToken || !apiKey) {
      console.warn('⚠️ [AUDIO] Transcription skipped: WhatsApp token or OpenRouter key not configured')
      return messages
    }
    const done = await Promise.all(targets.map((m) => transcribeMessage(m, accessToken, apiKey)))
    const byId = new Map(done.map((m) => [m.id, m]))
    return messages.map((m) => byId.get(m.id) ?? m)
  } catch (error) {
    console.warn('⚠️ [AUDIO] Transcription skipped:', error instanceof Error ? error.message : error)
    return messages
  }
}

/** Idade máxima do áudio transcrito só para o atendente: evita pagar por histórico antigo. */
const ATTENDANT_AUDIO_WINDOW_MS = 30 * 60 * 1000

/**
 * Áudio que chegou numa conversa sem IA: transcreve em segundo plano e grava no inbox.
 * Não gera resposta, não envia nada ao contato e nunca lança.
 */
export function scheduleAudioTranscription(whatsappMessageId: string): void {
  const task = async () => {
    try {
      const message = await inboxDb.findMessageByWhatsAppId(whatsappMessageId)
      if (message) await transcribePendingAudios([message])
    } catch (error) {
      console.warn('⚠️ [AUDIO] Attendant transcription failed:', error instanceof Error ? error.message : error)
    }
  }
  try {
    after(task)
  } catch {
    void task() // fora de um request (script/teste)
  }
}

/**
 * O job da IA foi pulado porque um atendente assumiu (ou pausou) entre a chegada do áudio e a
 * resposta: transcreve os áudios recentes para ele. Só grava no inbox e nunca lança.
 */
export async function transcribeRecentAudiosForAttendant(conversationId: string): Promise<void> {
  try {
    const { messages } = await inboxDb.listMessages(conversationId, { limit: 20 })
    const since = Date.now() - ATTENDANT_AUDIO_WINDOW_MS
    await transcribePendingAudios(messages.filter((m) => Date.parse(m.created_at) >= since))
  } catch (error) {
    console.warn('⚠️ [AUDIO] Attendant transcription failed:', error instanceof Error ? error.message : error)
  }
}
