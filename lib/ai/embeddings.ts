/**
 * AI Embeddings - Multi-Provider Factory
 *
 * Gera embeddings vetoriais para RAG usando o Vercel AI SDK.
 * Suporta múltiplos providers: Google, OpenAI, Voyage, Cohere.
 *
 * O usuário escolhe o provider na config do agente.
 * Default: Google gemini-embedding-001 (768 dimensões, $0.025/1M tokens)
 *
 * Quando AI Gateway está habilitado, usa o Gateway para roteamento inteligente.
 */

import { embed, embedMany } from 'ai'

// =============================================================================
// Types
// =============================================================================

export type EmbeddingProvider = 'google' | 'openai' | 'voyage' | 'cohere'

export interface EmbeddingConfig {
  provider: EmbeddingProvider
  model: string
  dimensions: number
  apiKey?: string
}

// Provider info para UI de seleção
export interface EmbeddingProviderInfo {
  id: EmbeddingProvider
  name: string
  models: Array<{
    id: string
    name: string
    dimensions: number
    pricePerMillion: number
  }>
}

// =============================================================================
// Provider Configurations (para UI)
// =============================================================================

/**
 * Providers de embedding disponíveis.
 *
 * IMPORTANTE: A coluna pgvector está configurada para 768 dimensões.
 * Todos os modelos abaixo estão configurados para gerar 768 dimensões.
 *
 * - Google Gemini: 768 é nativo
 * - OpenAI text-embedding-3: Suporta dimensões customizadas via API (reduzido de 1536 para 768)
 *
 * Isso permite trocar de provider SEM precisar re-indexar documentos!
 */
export const EMBEDDING_PROVIDERS: EmbeddingProviderInfo[] = [
  {
    id: 'google',
    name: 'Google (Recomendado)',
    models: [
      { id: 'gemini-embedding-001', name: 'Gemini Embedding 001', dimensions: 768, pricePerMillion: 0.025 },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    models: [
      // OpenAI text-embedding-3 suporta dimensões customizadas via API
      // Usamos 768 para compatibilidade com a coluna pgvector
      { id: 'text-embedding-3-small', name: 'Text Embedding 3 Small', dimensions: 768, pricePerMillion: 0.02 },
      { id: 'text-embedding-3-large', name: 'Text Embedding 3 Large', dimensions: 768, pricePerMillion: 0.13 },
    ],
  },
]

// =============================================================================
// Default Configuration
// =============================================================================

export const DEFAULT_EMBEDDING_CONFIG: Omit<EmbeddingConfig, 'apiKey'> = {
  provider: 'google',
  model: 'gemini-embedding-001',
  dimensions: 768,
}

// =============================================================================
// AI Gateway Configuration
// =============================================================================

const AI_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1'

// =============================================================================
// Provider Factory
// =============================================================================

/**
 * Cria o modelo de embedding via AI Gateway (OIDC).
 * Suporta Google e OpenAI. Voyage e Cohere não são suportados.
 */
async function getEmbeddingModel(config: EmbeddingConfig) {
  if (config.provider !== 'google' && config.provider !== 'openai') {
    // Voyage e Cohere não são suportados — usar Google ou OpenAI
    throw new Error(
      `Provider "${config.provider}" não suportado para embeddings. Use Google ou OpenAI.`
    )
  }

  // BYOK: com a chave do próprio provider de embedding, conecta direto.
  // O Gateway exige AI_GATEWAY_API_KEY/OIDC própria; com chave vazia ele falha
  // ("Authentication failed"), então preferimos a conexão direta quando temos a chave.
  const gatewayKey = process.env.VERCEL_OIDC_TOKEN || process.env.AI_GATEWAY_API_KEY

  if (config.apiKey) {
    if (config.provider === 'google') {
      const { createGoogleGenerativeAI } = await import('@ai-sdk/google')
      const google = createGoogleGenerativeAI({ apiKey: config.apiKey })
      console.log(`[embeddings] Direct Google model: ${config.model}`)
      return google.textEmbeddingModel(config.model)
    }
    const { createOpenAI } = await import('@ai-sdk/openai')
    const openai = createOpenAI({ apiKey: config.apiKey })
    console.log(`[embeddings] Direct OpenAI model: ${config.model}`)
    return openai.embedding(config.model)
  }

  if (gatewayKey) {
    const { createOpenAI } = await import('@ai-sdk/openai')
    const gatewayModelId = `${config.provider}/${config.model}`
    const openai = createOpenAI({ apiKey: gatewayKey, baseURL: AI_GATEWAY_BASE_URL })
    console.log(`[embeddings] Gateway model: ${gatewayModelId}`)
    return openai.embedding(gatewayModelId)
  }

  throw new Error(
    `Nenhuma chave de embedding disponível para ${config.provider}. Configure a API key do provider (ex.: google_api_key) ou AI_GATEWAY_API_KEY.`
  )
}

/**
 * Retorna providerOptions para o AI SDK
 * - Google: outputDimensionality e taskType (RETRIEVAL_QUERY vs RETRIEVAL_DOCUMENT)
 * - OpenAI: dimensions para text-embedding-3
 *
 * IMPORTANTE: Deve ser passado como `providerOptions: { ... }` no embed/embedMany
 */
function getProviderOptions(
  config: EmbeddingConfig,
  taskType: 'query' | 'document'
): Record<string, Record<string, string | number>> {
  switch (config.provider) {
    case 'google':
      return {
        google: {
          outputDimensionality: config.dimensions,
          taskType: taskType === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
        },
      }

    case 'openai':
      // OpenAI text-embedding-3 suporta dimensões customizadas
      if (config.model.includes('text-embedding-3')) {
        return {
          openai: {
            dimensions: config.dimensions,
          },
        }
      }
      return {}

    default:
      return {}
  }
}

// =============================================================================
// Embedding Functions
// =============================================================================

/**
 * Gera embedding para um único texto
 *
 * @param text - Texto para gerar embedding
 * @param config - Configuração do provider
 * @param taskType - 'query' para buscas, 'document' para indexação
 */
export async function generateEmbedding(
  text: string,
  config: EmbeddingConfig,
  taskType: 'query' | 'document' = 'query'
): Promise<number[]> {
  const model = await getEmbeddingModel(config)

  const { embedding } = await embed({
    model,
    value: text,
    experimental_telemetry: { isEnabled: false },
    providerOptions: getProviderOptions(config, taskType),
  })

  return embedding
}

/** Modelos de embedding do Google que o OpenRouter serve com o mesmo id (`google/<id>`). */
const OPENROUTER_GOOGLE_EMBEDDING_MODELS = new Set(['gemini-embedding-001', 'gemini-embedding-2'])

/** true quando a busca pode cair no OpenRouter com o MESMO modelo (vetores compatíveis). */
export function canUseOpenRouterEmbeddingFallback(config: EmbeddingConfig): boolean {
  return config.provider === 'google' && OPENROUTER_GOOGLE_EMBEDDING_MODELS.has(config.model)
}

/**
 * Embedding de consulta via OpenRouter (`POST <base>/embeddings`), com o mesmo modelo
 * Gemini usado na indexação. Usado como fallback quando a chave Google falha
 * (ex.: cota estourada). Valida o tamanho do vetor: dimensão diferente da indexada
 * quebraria a busca no pgvector, então é tratada como erro.
 */
export async function generateQueryEmbeddingViaOpenRouter(
  text: string,
  config: EmbeddingConfig,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number[]> {
  const baseURL = process.env.OPENROUTER_BASE_URL?.trim() || 'https://openrouter.ai/api/v1'
  const res = await fetchImpl(`${baseURL}/embeddings`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'SmartZap',
    },
    body: JSON.stringify({ model: `google/${config.model}`, input: text, dimensions: config.dimensions }),
  })
  if (!res.ok) {
    throw new Error(`OpenRouter embeddings HTTP ${res.status}`)
  }
  const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> }
  const embedding = json.data?.[0]?.embedding
  if (!Array.isArray(embedding) || embedding.length !== config.dimensions) {
    throw new Error(
      `OpenRouter embeddings: dimensão ${Array.isArray(embedding) ? embedding.length : 'ausente'} ≠ ${config.dimensions}`
    )
  }
  return embedding
}

/**
 * Gera embeddings para múltiplos textos (batch)
 * Mais eficiente que chamar generateEmbedding em loop
 *
 * @param texts - Array de textos
 * @param config - Configuração do provider
 * @param taskType - 'query' para buscas, 'document' para indexação
 */
export async function generateEmbeddings(
  texts: string[],
  config: EmbeddingConfig,
  taskType: 'query' | 'document' = 'document'
): Promise<number[][]> {
  const model = await getEmbeddingModel(config)

  const { embeddings } = await embedMany({
    model,
    values: texts,
    experimental_telemetry: { isEnabled: false },
    providerOptions: getProviderOptions(config, taskType),
  })

  return embeddings
}

// =============================================================================
// Chunking
// =============================================================================

const DEFAULT_CHUNK_SIZE = 1000
const DEFAULT_CHUNK_OVERLAP = 200
const MIN_CHUNK_LENGTH = 50

export interface ChunkingOptions {
  /** Tamanho máximo de cada chunk em caracteres (default: 1000) */
  chunkSize?: number
  /** Sobreposição entre chunks em caracteres (default: 200) */
  chunkOverlap?: number
  /** Tamanho mínimo de chunk para ser incluído (default: 50) */
  minChunkLength?: number
}

/**
 * Divide texto em chunks para indexação
 *
 * Usa chunking simples por caracteres com overlap.
 * Para casos mais avançados, considere semantic chunking ou RecursiveCharacterTextSplitter.
 */
export function chunkText(text: string, options: ChunkingOptions = {}): string[] {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE
  const chunkOverlap = options.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP
  const minChunkLength = options.minChunkLength ?? MIN_CHUNK_LENGTH

  // Normaliza whitespace
  const normalizedText = text.replace(/\s+/g, ' ').trim()

  if (normalizedText.length <= chunkSize) {
    return normalizedText.length >= minChunkLength ? [normalizedText] : []
  }

  const chunks: string[] = []
  let start = 0

  while (start < normalizedText.length) {
    let end = Math.min(start + chunkSize, normalizedText.length)

    // Tenta terminar em um limite de palavra ou frase
    if (end < normalizedText.length) {
      // Procura por quebra natural (., !, ?, \n) nos últimos 100 caracteres
      const searchStart = Math.max(end - 100, start)
      const lastSentenceEnd = Math.max(
        normalizedText.lastIndexOf('. ', end),
        normalizedText.lastIndexOf('! ', end),
        normalizedText.lastIndexOf('? ', end),
        normalizedText.lastIndexOf('\n', end)
      )

      if (lastSentenceEnd > searchStart) {
        end = lastSentenceEnd + 1
      } else {
        // Se não encontrou quebra de frase, tenta quebra de palavra
        const lastSpace = normalizedText.lastIndexOf(' ', end)
        if (lastSpace > searchStart) {
          end = lastSpace
        }
      }
    }

    const chunk = normalizedText.slice(start, end).trim()

    if (chunk.length >= minChunkLength) {
      chunks.push(chunk)
    }

    // Move start considerando overlap
    start = end - chunkOverlap
    if (start < 0) start = 0

    // Evita loop infinito
    if (start >= normalizedText.length - chunkOverlap) {
      break
    }
  }

  return chunks
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Converte embedding para formato pgvector
 *
 * IMPORTANTE: A coluna pgvector deve ter a mesma dimensão do modelo de embedding.
 * Google Gemini = 768, OpenAI small = 1536, etc.
 * Não use padding - use a dimensão exata conforme a documentação do Supabase.
 */
export function toPgVector(embedding: number[]): string {
  return `[${embedding.join(',')}]`
}

/**
 * Valida se config de embedding é válida
 */
export function validateEmbeddingConfig(config: Partial<EmbeddingConfig>): string | null {
  if (!config.provider) {
    return 'Provider de embedding não configurado'
  }

  if (!config.model) {
    return 'Modelo de embedding não configurado'
  }

  if (!config.dimensions || config.dimensions <= 0) {
    return 'Dimensões de embedding inválidas'
  }

  const provider = EMBEDDING_PROVIDERS.find((p) => p.id === config.provider)
  if (!provider) {
    return `Provider "${config.provider}" não suportado`
  }

  const model = provider.models.find((m) => m.id === config.model)
  if (!model) {
    return `Modelo "${config.model}" não encontrado para provider "${config.provider}"`
  }

  return null
}

/**
 * Obtém dimensões padrão para um modelo
 */
export function getModelDimensions(provider: EmbeddingProvider, model: string): number | null {
  const providerInfo = EMBEDDING_PROVIDERS.find((p) => p.id === provider)
  const modelInfo = providerInfo?.models.find((m) => m.id === model)
  return modelInfo?.dimensions ?? null
}
