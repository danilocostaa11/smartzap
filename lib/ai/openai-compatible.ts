/**
 * Provider "OpenAI compatível" — qualquer servidor que fale a API OpenAI
 * (`POST <base>/chat/completions`, `GET <base>/models`): CLI Proxy, LiteLLM,
 * vLLM, Ollama exposto etc. O usuário informa a URL base e a chave.
 *
 * Server-side: a URL precisa ser alcançável a partir da Vercel (HTTPS público).
 */

export interface OpenAICompatibleModelInfo {
  id: string
  name: string
}

/**
 * Normaliza e valida a URL base. Aceita `https://` e, só para desenvolvimento,
 * `http://localhost`/`127.0.0.1`. Remove barras finais.
 * @returns a URL normalizada ou `null` se inválida.
 */
export function normalizeOpenAICompatibleBaseUrl(raw?: string | null): string | null {
  const value = (raw || '').trim().replace(/\/+$/, '')
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.username || url.password) return null
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol === 'https:') return value
  if (url.protocol === 'http:' && isLocal) return value
  return null
}

/**
 * Lista modelos em `GET <base>/models` (formato OpenAI `{ data: [{ id }] }`).
 * Lança erro com status HTTP legível quando a chamada falha.
 */
export async function fetchOpenAICompatibleModels(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<OpenAICompatibleModelInfo[]> {
  const res = await fetchImpl(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    const error = new Error(`HTTP ${res.status}`) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  const json = (await res.json()) as { data?: Array<{ id?: unknown }> }
  return (json.data ?? [])
    .map((m) => (typeof m.id === 'string' ? m.id : ''))
    .filter(Boolean)
    .sort()
    .map((id) => ({ id, name: id }))
}

/** Cria o LanguageModel (Chat Completions) para o servidor OpenAI compatível. */
export async function createOpenAICompatibleModel(modelId: string, apiKey: string, baseURL: string) {
  const { createOpenAI } = await import('@ai-sdk/openai')
  return createOpenAI({ apiKey, baseURL, name: 'openai-compatible' }).chat(modelId)
}
