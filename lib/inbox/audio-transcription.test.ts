// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxMessage } from '@/types'

const mocks = vi.hoisted(() => ({
  updateMessageContent: vi.fn(),
  findMessageByWhatsAppId: vi.fn(),
  listMessages: vi.fn(),
  getWhatsAppCredentials: vi.fn(),
  getAiDirectConfig: vi.fn(),
}))
vi.mock('@/lib/inbox/inbox-db', () => ({
  inboxDb: {
    updateMessageContent: mocks.updateMessageContent,
    findMessageByWhatsAppId: mocks.findMessageByWhatsAppId,
    listMessages: mocks.listMessages,
  },
}))
vi.mock('@/lib/whatsapp-credentials', () => ({ getWhatsAppCredentials: mocks.getWhatsAppCredentials }))
vi.mock('@/lib/ai/ai-center-config', () => ({ getAiDirectConfig: mocks.getAiDirectConfig }))

import {
  AUDIO_TRANSCRIPT_PREFIX,
  AUDIO_TRANSCRIPTION_MODELS,
  MAX_AUDIO_BYTES,
  cleanTranscript,
  extractMediaId,
  oggDurationSeconds,
  removeTranscriptEcho,
  scheduleAudioTranscription,
  transcribePendingAudios,
  transcribeRecentAudiosForAttendant,
} from './audio-transcription'

const MEDIA_URL = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=123456&ext=1&hash=abc'

/** OGG mínimo: uma página inicial e uma última com a duração em granules de 48 kHz. */
function ogg(seconds: number): Buffer {
  const page = (granule: number) => {
    const b = Buffer.alloc(28)
    b.write('OggS', 0, 'latin1')
    b.writeBigInt64LE(BigInt(granule), 6)
    return b
  }
  return Buffer.concat([page(0), page(Math.round(seconds * 48_000))])
}

function audioMessage(id = 'm1', extra: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id,
    conversation_id: 'c1',
    direction: 'inbound',
    content: '[audio]',
    message_type: 'audio',
    media_url: MEDIA_URL,
    payload: { raw_type: 'audio', timestamp: '1' },
    ...extra,
  } as InboxMessage
}

interface FakeNet {
  meta?: () => Response
  media?: () => Response
  stt?: (model: string) => Response
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const okMeta = (extra: Record<string, unknown> = {}) =>
  json({ url: 'https://lookaside.fbsbx.com/x', mime_type: 'audio/ogg; codecs=opus', file_size: 56, ...extra })

function stubNet(net: FakeNet = {}) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://graph.facebook.com/')) return (net.meta ?? okMeta)()
    if (url.includes('openrouter.ai')) {
      const { model } = JSON.parse(String(init?.body))
      return (net.stt ?? (() => json({ text: 'Bom dia, qual o endereço?' })))(model)
    }
    return (net.media ?? (() => new Response(new Uint8Array(ogg(4)))))()
  })
  vi.stubGlobal('fetch', fetchMock)
  const calls = (part: string) => fetchMock.mock.calls.filter(([u]) => String(u).includes(part))
  return { fetchMock, calls }
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  mocks.updateMessageContent.mockReset().mockResolvedValue(undefined)
  mocks.getWhatsAppCredentials.mockReset().mockResolvedValue({ accessToken: 'meta-token' })
  mocks.getAiDirectConfig.mockReset().mockResolvedValue({ openrouterApiKey: 'or-key' })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('transcribePendingAudios', () => {
  it('baixa, transcreve em português, marca o texto e grava no inbox', async () => {
    const { calls } = stubNet()
    const text = { ...audioMessage('m0'), message_type: 'text', content: 'oi', media_url: null } as InboxMessage

    const result = await transcribePendingAudios([text, audioMessage()])

    expect(result.map((m) => m.id)).toEqual(['m0', 'm1'])
    expect(result[0]).toBe(text)
    expect(result[1].content).toBe(`${AUDIO_TRANSCRIPT_PREFIX} Bom dia, qual o endereço?`)
    expect(mocks.updateMessageContent).toHaveBeenCalledExactlyOnceWith('m1', {
      content: result[1].content,
      payload: { raw_type: 'audio', timestamp: '1', transcription: { status: 'done', model: AUDIO_TRANSCRIPTION_MODELS[0] } },
    })
    expect(String(calls('graph.facebook.com')[0][0])).toMatch(/\/123456$/)
    const body = JSON.parse(String(calls('openrouter.ai')[0][1]?.body))
    expect(body).toMatchObject({ model: AUDIO_TRANSCRIPTION_MODELS[0], language: 'pt', input_audio: { format: 'ogg' } })
    expect(Buffer.from(body.input_audio.data, 'base64').equals(ogg(4))).toBe(true)
  })

  it('usa o modelo reserva quando o principal dá erro', async () => {
    const { calls } = stubNet({ stt: (m) => (m === AUDIO_TRANSCRIPTION_MODELS[0] ? json({}, 402) : json({ text: 'Oi' })) })
    const [m] = await transcribePendingAudios([audioMessage()])
    expect(m.content).toBe(`${AUDIO_TRANSCRIPT_PREFIX} Oi`)
    expect(calls('openrouter.ai')).toHaveLength(2)
  })

  it.each<[string, FakeNet, string, number]>([
    ['mídia expirada na Meta', { meta: () => json({ error: {} }, 400) }, 'download-failed', 0],
    ['download com erro', { media: () => new Response('x', { status: 500 }) }, 'download-failed', 0],
    ['rede fora do ar', { meta: () => { throw new TypeError('fetch failed') } }, 'download-failed', 0],
    ['arquivo vazio', { media: () => new Response(new Uint8Array()) }, 'empty', 0],
    ['longo demais (15 min)', { media: () => new Response(new Uint8Array(ogg(927))) }, 'too-long', 0],
    ['grande demais', { meta: () => okMeta({ file_size: MAX_AUDIO_BYTES + 1 }) }, 'too-large', 0],
    ['formato sem suporte', { meta: () => okMeta({ mime_type: 'audio/amr' }) }, 'unsupported-format', 0],
    ['transcrição fora do ar', { stt: () => json({}, 500) }, 'transcription-failed', 2],
    ['sem fala', { stt: () => json({ text: '' }) }, 'empty', 1],
    ['só marcação de som', { stt: () => json({ text: '[ruído de fundo] ...' }) }, 'empty', 1],
  ])('%s: mantém "[audio]", registra o motivo e não lança', async (_name, net, reason, sttCalls) => {
    const { calls } = stubNet(net)
    const [m] = await transcribePendingAudios([audioMessage()])
    expect(m.content).toBe('[audio]')
    expect(m.payload?.transcription).toEqual({ status: 'failed', reason })
    expect(calls('openrouter.ai')).toHaveLength(sttCalls)
  })

  it('não manda o token da Meta para host de fora da Meta', async () => {
    const { fetchMock } = stubNet({ meta: () => okMeta({ url: 'https://evil.example/fbsbx.com' }) })
    const [m] = await transcribePendingAudios([audioMessage()])
    expect(m.payload?.transcription).toEqual({ status: 'failed', reason: 'download-failed' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('não transcreve de novo o que já passou pela transcrição, nem áudio enviado por nós', async () => {
    const { fetchMock } = stubNet()
    const messages = [
      audioMessage('a', { payload: { transcription: { status: 'done' } } }),
      audioMessage('b', { payload: { transcription: { status: 'failed', reason: 'empty' } } }),
      audioMessage('c', { direction: 'outbound' }),
    ]
    expect(await transcribePendingAudios(messages)).toBe(messages)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sem chave do OpenRouter, desligado por variável ou com erro ao ler a configuração: nada muda', async () => {
    const { fetchMock } = stubNet()
    const messages = [audioMessage()]
    mocks.getAiDirectConfig.mockResolvedValueOnce({ openrouterApiKey: '' })
    expect(await transcribePendingAudios(messages)).toBe(messages)
    mocks.getAiDirectConfig.mockRejectedValueOnce(new Error('db'))
    expect(await transcribePendingAudios(messages)).toBe(messages)
    vi.stubEnv('AUDIO_TRANSCRIPTION_ENABLED', 'false')
    expect(await transcribePendingAudios(messages)).toBe(messages)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falha ao gravar no banco não perde a transcrição para a IA', async () => {
    stubNet()
    mocks.updateMessageContent.mockRejectedValue(new Error('db'))
    const [m] = await transcribePendingAudios([audioMessage()])
    expect(m.content).toContain('qual o endereço?')
  })
})

describe('funções puras', () => {
  it('extractMediaId', () => {
    expect(extractMediaId(MEDIA_URL)).toBe('123456')
    expect(extractMediaId('https://x.com/?mid=../me')).toBeNull()
    expect(extractMediaId('nada')).toBeNull()
    expect(extractMediaId(null)).toBeNull()
  })
  it('oggDurationSeconds', () => {
    expect(oggDurationSeconds(ogg(12.5))).toBe(12.5)
    expect(oggDurationSeconds(Buffer.from('ID3 isto não é ogg'))).toBeNull()
  })
  it('cleanTranscript', () => {
    expect(cleanTranscript('[som de moto] Bom dia,\n eu queria')).toBe('Bom dia, eu queria')
    expect(cleanTranscript('...')).toBe('')
    expect(cleanTranscript(undefined)).toBe('')
  })
})

describe('removeTranscriptEcho', () => {
  const heard = [audioMessage('a', { content: `${AUDIO_TRANSCRIPT_PREFIX} Oi, bom dia. Eu queria saber onde fica.` })]

  it.each([
    ['literal entre aspas', 'Você disse: "Oi, bom dia. Eu queria saber onde fica." Fica na Lapa.', 'Você disse: Fica na Lapa.'],
    ['outra caixa e pontuação', 'oi bom dia, eu queria saber onde fica!\n\nFica na Lapa.', 'Fica na Lapa.'],
    ['com o marcador', '🎤 [áudio transcrito] Oi, bom dia. Eu queria saber onde fica.\n\nFica na Lapa.', 'Fica na Lapa.'],
    ['só o marcador', '[áudio transcrito] Fica na Lapa.', 'Fica na Lapa.'],
    ['só o eco', 'Oi, bom dia. Eu queria saber onde fica.', ''],
  ])('tira o eco: %s', (_name, reply, expected) => {
    expect(removeTranscriptEcho(reply, heard)).toBe(expected)
  })

  it('não mexe em resposta normal, em fala curta nem em texto escrito pelo contato', () => {
    const reply = 'Bom dia!  Fica na Lapa.\n\nQuer visitar?'
    expect(removeTranscriptEcho(reply, heard)).toBe(reply)
    expect(removeTranscriptEcho('Bom dia! Tudo bem?', [audioMessage('b', { content: `${AUDIO_TRANSCRIPT_PREFIX} Bom dia` })])).toBe('Bom dia! Tudo bem?')
    const typed = { ...audioMessage('c'), message_type: 'text', content: 'quero saber o preço da unidade' } as InboxMessage
    expect(removeTranscriptEcho('Entendi: quero saber o preço da unidade.', [typed])).toBe('Entendi: quero saber o preço da unidade.')
  })
})

describe('áudio em atendimento humano (só grava no inbox)', () => {
  const openRouterAndMeta = ['https://graph.facebook.com/v24.0/123456', 'https://lookaside.fbsbx.com/x', 'https://openrouter.ai/api/v1/audio/transcriptions']

  it('transcreve e grava, sem nenhuma chamada além de baixar e transcrever', async () => {
    const { fetchMock } = stubNet()
    mocks.findMessageByWhatsAppId.mockResolvedValue(audioMessage())

    scheduleAudioTranscription('wamid.1')

    await vi.waitFor(() => expect(mocks.updateMessageContent).toHaveBeenCalledTimes(1))
    expect(mocks.updateMessageContent.mock.calls[0]).toMatchObject([
      'm1',
      { content: `${AUDIO_TRANSCRIPT_PREFIX} Bom dia, qual o endereço?`, payload: { raw_type: 'audio', transcription: { status: 'done' } } },
    ])
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual(openRouterAndMeta)
  })

  it('já transcrito, mensagem inexistente ou erro no banco: não paga de novo e não lança', async () => {
    const { fetchMock } = stubNet()
    mocks.findMessageByWhatsAppId
      .mockResolvedValueOnce(audioMessage('m1', { payload: { transcription: { status: 'done' } } }))
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('db down'))

    for (let i = 0; i < 3; i++) expect(() => scheduleAudioTranscription('wamid.1')).not.toThrow()
    await new Promise((r) => setTimeout(r, 10))

    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.updateMessageContent).not.toHaveBeenCalled()
  })

  it('atendente assumiu antes da resposta: transcreve só os áudios recentes', async () => {
    stubNet()
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    mocks.listMessages.mockResolvedValue({
      messages: [audioMessage('velho', { created_at: at(60) }), audioMessage('novo', { created_at: at(1) })],
      hasMore: false,
    })

    await transcribeRecentAudiosForAttendant('c1')
    expect(mocks.updateMessageContent.mock.calls.map(([id]) => id)).toEqual(['novo'])

    mocks.listMessages.mockRejectedValue(new Error('db down'))
    await expect(transcribeRecentAudiosForAttendant('c1')).resolves.toBeUndefined()
  })
})
