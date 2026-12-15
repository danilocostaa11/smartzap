/**
 * Mem0 Client - Memória persistente para conversas
 *
 * Integra com Vercel AI SDK usando funções standalone.
 * Graceful degradation: se Mem0 falhar, o sistema continua funcionando.
 *
 * ISOLAMENTO POR LEAD (obrigatório):
 * Não usamos mais `getMemories`/`addMemories` do `@mem0/vercel-ai-provider`.
 * O provider monta o filtro de busca com OR entre user_id, app_id e agent_id,
 * o que faz uma conversa receber memórias de OUTROS leads (inclusive as
 * memórias guardadas só no escopo do agente). Agora:
 * - Busca: POST /v2/memories/search/ com filtro AND { user_id, app_id }.
 *   Sem user_id não há busca. Resultados com user_id diferente são descartados.
 * - Gravação: POST /v1/memories/ só com user_id + app_id (sem agent_id no
 *   topo), para o Mem0 não criar memórias compartilhadas no escopo do agente.
 *   O agente vai em metadata.agent_id.
 *
 * A API key pode vir de:
 * 1. Supabase (tabela settings) - prioridade
 * 2. process.env.MEM0_API_KEY - fallback
 *
 * @see docs/MEM0_INTEGRATION.md para documentação completa
 */

import { settingsDb } from '@/lib/supabase-db'

// =============================================================================
// Types
// =============================================================================

export interface Mem0Config {
  user_id: string // Telefone do contato (identificador único) — obrigatório
  agent_id?: string // ID do agente AI — só vai em metadata, nunca como escopo
  app_id?: string // Identificador da aplicação
}

export interface MemoryContext {
  systemPromptAddition: string // Memórias formatadas para system prompt
  memoryCount: number
}

export interface UserMemory {
  id: string
  memory: string
  created_at?: string
  updated_at?: string
}

export interface UserMemoriesResult {
  memories: UserMemory[]
  count: number
}

interface Mem0Credentials {
  apiKey: string | null
  enabled: boolean
}

interface Mem0Memory {
  id?: string
  memory: string
  user_id?: string | null
  hash?: string
  created_at?: string
  updated_at?: string
}

// =============================================================================
// Constants
// =============================================================================

const MEM0_TIMEOUT_MS = 3000 // 3 segundos de timeout
const MEM0_HOST = 'https://api.mem0.ai'
const MEM0_API_BASE = `${MEM0_HOST}/v1`
const APP_ID = 'smartzap'
const SEARCH_TOP_K = 5

// Cache em memória (evita bater no banco em toda requisição)
let credentialsCache: Mem0Credentials | null = null
let cacheTimestamp = 0
const CACHE_TTL_MS = 60_000 // 1 minuto

// =============================================================================
// Helpers
// =============================================================================

/**
 * Wrapper para Promise com timeout
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Mem0 timeout after ${ms}ms`)), ms)
    ),
  ])
}

/**
 * fetch com timeout real (aborta a requisição ao estourar o prazo)
 */
async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await withTimeout(fetch(url, { ...init, signal: controller.signal }), ms)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Normaliza a resposta do Mem0 (array direto ou { results: [...] })
 */
function extractMemoryList(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[]
  if (data && typeof data === 'object' && Array.isArray((data as { results?: unknown }).results)) {
    return (data as { results: Record<string, unknown>[] }).results
  }
  return []
}

/**
 * Defesa extra: mantém só memórias cujo user_id é exatamente o pedido.
 * Memórias sem user_id (escopo do agente) ou de outro lead são descartadas.
 */
function keepOnlyUserMemories(list: Record<string, unknown>[], userId: string): Record<string, unknown>[] {
  return list.filter(
    (m) => typeof m.memory === 'string' && m.memory.length > 0 && m.user_id === userId
  )
}

/**
 * Filtro AND user_id + app_id (nunca OR, nunca agent_id)
 */
export function buildUserScopedFilters(userId: string, appId: string = APP_ID) {
  return {
    AND: [{ user_id: userId }, { app_id: appId }],
  }
}

/**
 * Busca credenciais do Mem0 (banco + env fallback)
 * Usa cache em memória para evitar queries frequentes.
 */
async function getMem0Credentials(): Promise<Mem0Credentials> {
  // Verifica cache
  const now = Date.now()
  if (credentialsCache && now - cacheTimestamp < CACHE_TTL_MS) {
    return credentialsCache
  }

  try {
    // Tenta buscar do Supabase
    const [enabledRaw, apiKeyFromDb] = await Promise.all([
      settingsDb.get('mem0_enabled'),
      settingsDb.get('mem0_api_key'),
    ])

    // settingsDb.get retorna string | null, então só precisa comparar com 'true'
    const enabled = enabledRaw === 'true'
    const apiKey = apiKeyFromDb || process.env.MEM0_API_KEY || null

    console.log(`[mem0] Credentials loaded: enabled=${enabled} (raw: ${enabledRaw}, type: ${typeof enabledRaw}), hasApiKey=${!!apiKey}`)

    credentialsCache = { apiKey, enabled }
    cacheTimestamp = now

    return credentialsCache
  } catch (error) {
    // Se falhar ao buscar do banco, usa env var
    console.warn('[mem0] Failed to fetch credentials from DB, using env fallback')
    const apiKey = process.env.MEM0_API_KEY || null
    // Se usando env, considera habilitado se a key existir
    credentialsCache = { apiKey, enabled: !!apiKey }
    cacheTimestamp = now

    return credentialsCache
  }
}

/**
 * Formata array de memórias para texto limpo (sem boilerplate)
 */
function formatMemoriesForPrompt(memories: Mem0Memory[]): string {
  if (!memories || memories.length === 0) {
    return ''
  }

  const memoriesText = memories
    .map((m) => `• ${m.memory}`)
    .join('\n')

  return `
## Contexto do Usuário
Informações relevantes sobre este usuário de conversas anteriores:

${memoriesText}

Use este contexto para personalizar sua resposta quando apropriado.
`.trim()
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Verifica se Mem0 está configurado e habilitado
 * Versão síncrona que usa o cache (pode estar desatualizado)
 */
export function isMem0Enabled(): boolean {
  // Se tem cache, usa
  if (credentialsCache) {
    return credentialsCache.enabled && !!credentialsCache.apiKey
  }
  // Fallback: verifica env var
  return !!process.env.MEM0_API_KEY
}

/**
 * Verifica se Mem0 está configurado e habilitado (versão async, mais precisa)
 */
export async function isMem0EnabledAsync(): Promise<boolean> {
  const creds = await getMem0Credentials()
  return creds.enabled && !!creds.apiKey
}

/**
 * Recupera memórias relevantes para a conversa atual.
 * Retorna texto formatado para adicionar ao system prompt.
 *
 * Filtro AND user_id + app_id. Sem user_id não busca nada.
 *
 * Em caso de erro ou timeout, retorna contexto vazio (graceful degradation).
 */
export async function fetchRelevantMemories(
  query: string,
  config: Mem0Config
): Promise<MemoryContext> {
  const creds = await getMem0Credentials()

  if (!creds.enabled || !creds.apiKey) {
    return { systemPromptAddition: '', memoryCount: 0 }
  }

  const userId = (config.user_id || '').trim()
  if (!userId) {
    // Sem telefone → sem memória (nunca buscar fora do escopo do lead)
    return { systemPromptAddition: '', memoryCount: 0 }
  }

  const startTime = Date.now()

  try {
    const response = await fetchWithTimeout(
      `${MEM0_HOST}/v2/memories/search/`,
      {
        method: 'POST',
        headers: {
          Authorization: `Token ${creds.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          filters: buildUserScopedFilters(userId, config.app_id || APP_ID),
          top_k: SEARCH_TOP_K,
        }),
      },
      MEM0_TIMEOUT_MS
    )

    if (!response.ok) {
      throw new Error(`Mem0 API error: ${response.status}`)
    }

    const raw = extractMemoryList(await response.json())
    const memories = keepOnlyUserMemories(raw, userId) as unknown as Mem0Memory[]

    const latency = Date.now() - startTime
    const discarded = raw.length - memories.length
    if (discarded > 0) {
      console.warn(`[mem0] Discarded ${discarded} memories outside user scope (${latency}ms)`)
    }

    if (memories.length === 0) {
      console.log(`[mem0] No memories found (${latency}ms)`)
      return { systemPromptAddition: '', memoryCount: 0 }
    }

    console.log(`[mem0] Found ${memories.length} memories (${latency}ms)`)

    const systemPromptAddition = formatMemoriesForPrompt(memories)

    return { systemPromptAddition, memoryCount: memories.length }
  } catch (error) {
    const latency = Date.now() - startTime
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    console.warn(`[mem0] Skipping memories (${latency}ms): ${errorMessage}`)
    return { systemPromptAddition: '', memoryCount: 0 }
  }
}

/**
 * Salva a interação atual como memória do lead.
 * Executa em background (fire-and-forget).
 *
 * Grava SOMENTE com user_id + app_id. agent_id não é enviado como escopo
 * (o Mem0 criaria memórias compartilhadas entre leads); vai em metadata.
 */
export async function saveInteractionMemory(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  config: Mem0Config
): Promise<boolean> {
  const creds = await getMem0Credentials()

  if (!creds.enabled || !creds.apiKey) {
    return false
  }

  const userId = (config.user_id || '').trim()
  if (!userId) {
    return false
  }

  try {
    const body: Record<string, unknown> = {
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      user_id: userId,
      app_id: config.app_id || APP_ID,
      version: 'v2',
    }
    if (config.agent_id) {
      body.metadata = { agent_id: config.agent_id }
    }

    const response = await fetchWithTimeout(
      `${MEM0_API_BASE}/memories/`,
      {
        method: 'POST',
        headers: {
          Authorization: `Token ${creds.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      MEM0_TIMEOUT_MS
    )

    if (!response.ok) {
      throw new Error(`Mem0 API error: ${response.status}`)
    }

    console.log('[mem0] Saved interaction')
    return true
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    console.warn(`[mem0] Failed to save memory: ${errorMessage}`)
    return false
  }
}

/**
 * Busca todas as memórias de um usuário.
 * Útil para mostrar contexto a atendentes humanos.
 *
 * Usa a API REST do Mem0 diretamente (o SDK Vercel AI não expõe essa função).
 */
export async function getAllUserMemories(userId: string): Promise<UserMemoriesResult> {
  const creds = await getMem0Credentials()

  if (!creds.enabled || !creds.apiKey) {
    return { memories: [], count: 0 }
  }

  const scopedUserId = (userId || '').trim()
  if (!scopedUserId) {
    return { memories: [], count: 0 }
  }

  try {
    // Usa POST /v2/memories/ com filtros (app_id é obrigatório pois salvamos com ele)
    const url = `${MEM0_API_BASE.replace('/v1', '/v2')}/memories/`
    const body = {
      filters: buildUserScopedFilters(scopedUserId),
    }

    const response = await withTimeout(
      fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Token ${creds.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
      MEM0_TIMEOUT_MS * 2
    )

    if (!response.ok) {
      const errorText = await response.text()
      console.error(`[mem0] getAllUserMemories error: ${response.status} - ${errorText}`)
      throw new Error(`Mem0 API error: ${response.status}`)
    }

    // v2 retorna array (ou { results }); descarta o que não for deste lead
    const rawMemories = extractMemoryList(await response.json())
    const memories = keepOnlyUserMemories(rawMemories, scopedUserId).map((m) => ({
      id: m.id as string,
      memory: m.memory as string,
      created_at: m.created_at as string | undefined,
      updated_at: m.updated_at as string | undefined,
    }))

    console.log(`[mem0] Retrieved ${memories.length} memories`)
    return { memories, count: memories.length }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    console.warn(`[mem0] Failed to get all memories: ${errorMessage}`)
    return { memories: [], count: 0 }
  }
}

/**
 * Deleta uma memória específica por ID.
 */
export async function deleteMemoryById(memoryId: string): Promise<boolean> {
  const creds = await getMem0Credentials()

  if (!creds.enabled || !creds.apiKey) {
    return false
  }

  try {
    const response = await withTimeout(
      fetch(`${MEM0_API_BASE}/memories/${memoryId}/`, {
        method: 'DELETE',
        headers: {
          Authorization: `Token ${creds.apiKey}`,
        },
      }),
      MEM0_TIMEOUT_MS
    )

    if (!response.ok) {
      throw new Error(`Mem0 API error: ${response.status}`)
    }

    console.log(`[mem0] Deleted memory ${memoryId}`)
    return true
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    console.warn(`[mem0] Failed to delete memory: ${errorMessage}`)
    return false
  }
}

/**
 * Deleta todas as memórias de um usuário.
 * Usado para compliance com LGPD (direito ao esquecimento).
 *
 * Usa a API REST do Mem0 diretamente.
 */
export async function deleteUserMemories(userId: string): Promise<{ success: boolean; deletedCount: number }> {
  const creds = await getMem0Credentials()

  if (!creds.enabled || !creds.apiKey) {
    return { success: false, deletedCount: 0 }
  }

  try {
    const response = await withTimeout(
      fetch(`${MEM0_API_BASE}/memories/?user_id=${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Token ${creds.apiKey}`,
          'Content-Type': 'application/json',
        },
      }),
      MEM0_TIMEOUT_MS * 2
    )

    if (!response.ok) {
      throw new Error(`Mem0 API error: ${response.status}`)
    }

    const data = await response.json()
    const deletedCount = data.deleted_count || 0

    console.log(`[mem0] Deleted ${deletedCount} memories for ${userId}`)
    return { success: true, deletedCount }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    console.warn(`[mem0] Failed to delete memories: ${errorMessage}`)
    return { success: false, deletedCount: 0 }
  }
}

/**
 * Limpa o cache de credenciais.
 * Útil para forçar a releitura após mudanças nas configurações.
 */
export function clearMem0Cache(): void {
  credentialsCache = null
  cacheTimestamp = 0
}
