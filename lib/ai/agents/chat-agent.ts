/**
 * Chat Agent - Tool-based RAG (Vercel AI SDK pattern)
 *
 * Agente de chat que processa conversas do inbox usando IA.
 * Suporta Google Gemini e OpenAI diretamente com chave do usuário.
 *
 * Usa RAG próprio com Supabase pgvector seguindo o padrão recomendado pela Vercel:
 * - O LLM recebe uma tool `searchKnowledgeBase` e DECIDE quando usá-la
 * - Para saudações ("oie") → responde direto, sem buscar
 * - Para perguntas ("qual o horário?") → chama a tool, depois responde
 *
 * Isso é mais eficiente que "eager RAG" (sempre buscar) porque:
 * - Reduz latência em mensagens que não precisam de contexto
 * - Reduz custos de embedding (menos queries)
 * - Evita injetar ruído em conversas simples
 */

import { z } from 'zod'
import { getSupabaseAdmin } from '@/lib/supabase'
import { getAiDirectConfig } from '@/lib/ai/ai-center-config'
import { createDirectModel } from '@/lib/ai/direct-model'
import {
  resolveMaxOutputTokens,
  resolveProviderOptions,
  resolveReasoningLevel,
  resolveTemperature,
  supportsForcedToolChoice,
} from '@/lib/ai/model-capabilities'
import { attemptTimeoutMs as computeAttemptTimeoutMs, canStartAttempt } from './attempt-budget'
import { classifyModelError, describeModelError } from '@/lib/ai/model-errors'
import { selectPendingInboundMessages } from '@/lib/inbox/ai-debounce'
import type { AIAgent, InboxConversation, InboxMessage } from '@/types'
import {
  endsWithUserMessage,
  toAIChatMessages,
  trimTrailingAssistantMessages,
  type AIChatMessage,
} from './chat-history'

// NOTE: AI dependencies are imported DYNAMICALLY inside processChatAgent
// This is required because static imports can cause issues when called from
// background contexts (like debounced webhook handlers)

/**
 * Heurística: a mensagem parece uma pergunta factual que provavelmente precisa
 * da base de conhecimento? Usada para pré-buscar RAG quando o LLM (toolChoice=auto)
 * tende a pular a tool searchKnowledgeBase.
 */
function shouldPrefetchKnowledge(text: string): boolean {
  const q = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

  // Saudações / respostas curtas de fluxo → sem prefetch
  if (q.length < 12) return false
  if (/^(oi|oie|ola|ok|sim|nao|obrigad|blz|valeu|tudo bem)\b/.test(q)) return false

  // Gatilhos factuais genéricos (perguntas sobre produto, regras, preços, horários, etc.)
  return (
    /\b(preco|valor|quanto custa|plano|horario|funciona|endereco|localiz|regra|criterio|requisito|elegib|documenta|prazo|entrega|garantia|politica|como (funciona|faco|faz)|o que (tem|voce tem|voces tem)|quais|onde|quando)\b/.test(q) ||
    /\b(me (passa|fala|explica|manda)|explica|detalhe|informa)\b/.test(q)
  )
}

// =============================================================================
// Debounce Manager
// =============================================================================

/**
 * Track pending responses to implement debounce
 * Key: conversationId, Value: timeout handle and last message timestamp
 */
const pendingResponses = new Map<
  string,
  {
    timeout: NodeJS.Timeout
    lastMessageAt: number
    messageIds: string[]
  }
>()

/**
 * Check if we should wait for more messages (debounce)
 * Returns true if we should delay processing
 */
export function shouldDebounce(
  conversationId: string,
  debounceSec: number = 5
): boolean {
  const pending = pendingResponses.get(conversationId)
  if (!pending) return false

  const elapsed = Date.now() - pending.lastMessageAt
  return elapsed < debounceSec * 1000
}

/**
 * Schedule agent processing with debounce
 * Returns a promise that resolves when processing should begin
 */
export function scheduleWithDebounce(
  conversationId: string,
  messageId: string,
  debounceSec: number = 5
): Promise<string[]> {
  return new Promise((resolve) => {
    const pending = pendingResponses.get(conversationId)

    // Clear existing timeout
    if (pending?.timeout) {
      clearTimeout(pending.timeout)
    }

    // Accumulate message IDs
    const messageIds = pending?.messageIds || []
    messageIds.push(messageId)

    // Set new timeout
    const timeout = setTimeout(() => {
      const accumulated = pendingResponses.get(conversationId)
      pendingResponses.delete(conversationId)
      resolve(accumulated?.messageIds || messageIds)
    }, debounceSec * 1000)

    pendingResponses.set(conversationId, {
      timeout,
      lastMessageAt: Date.now(),
      messageIds,
    })
  })
}

/**
 * Cancel pending debounce for a conversation
 */
export function cancelDebounce(conversationId: string): void {
  const pending = pendingResponses.get(conversationId)
  if (pending?.timeout) {
    clearTimeout(pending.timeout)
    pendingResponses.delete(conversationId)
  }
}

// =============================================================================
// Types
// =============================================================================

export interface ContactContext {
  name?: string
  email?: string
  created_at?: string
}

export interface SupportAgentConfig {
  agent: AIAgent
  conversation: InboxConversation
  messages: InboxMessage[]
  contactData?: ContactContext
  /**
   * Instante (epoch ms) até o qual a geração precisa terminar — usado para não iniciar
   * um retry que não caberia no tempo da função serverless. Default: agora + 240s.
   */
  deadlineAt?: number
}

export type SupportAgentSkipReason = 'no-pending-user-message'

export interface SupportAgentResult {
  success: boolean
  response?: SupportResponse
  error?: string
  latencyMs: number
  logId?: string
  /** true quando a IA NÃO foi chamada de propósito (nada a responder). Sem handoff, sem resposta. */
  skipped?: boolean
  skipReason?: SupportAgentSkipReason
}

// =============================================================================
// Response Schema
// =============================================================================

// Schema base (sem handoff)
const baseResponseSchema = z.object({
  message: z.string().describe('A resposta para enviar ao usuário'),
  sentiment: z
    .enum(['positive', 'neutral', 'negative', 'frustrated'])
    .describe('Sentimento detectado na mensagem do usuário'),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe('Nível de confiança na resposta (0 = incerto, 1 = certo)'),
  sources: z
    .array(
      z.object({
        title: z.string(),
        content: z.string(),
      })
    )
    .optional()
    .describe('Fontes utilizadas para gerar a resposta'),
  shouldQuoteUserMessage: z
    .boolean()
    .optional()
    .describe('Se a resposta deve citar a mensagem do usuário (aparecer como reply)'),
})

// Campos de handoff (adicionados quando habilitado)
// NOTA: A lógica de QUANDO fazer handoff deve estar no system_prompt do agente,
// não aqui. Este schema apenas define a estrutura da resposta.
const handoffFields = {
  shouldHandoff: z
    .boolean()
    .describe('Se deve transferir para um atendente humano'),
  handoffReason: z
    .string()
    .optional()
    .describe('Motivo da transferência para humano'),
  handoffSummary: z
    .string()
    .optional()
    .describe('Resumo da conversa para o atendente'),
}

// Schema completo (com handoff) - mantido para compatibilidade
const supportResponseSchema = baseResponseSchema.extend(handoffFields)

/**
 * Gera o schema de resposta baseado na configuração do agente
 */
function getResponseSchema(handoffEnabled: boolean) {
  if (handoffEnabled) {
    return baseResponseSchema.extend(handoffFields)
  }
  return baseResponseSchema
}

export type SupportResponse = z.infer<typeof supportResponseSchema>

// =============================================================================
// Constants
// =============================================================================

const DEFAULT_MAX_TOKENS = 2048
const MAX_TOOL_RETRIES = 2 // Tentativas extras quando LLM não chama respond tool

/**
 * Retry para erros TRANSITÓRIOS do provider (5xx, 429, timeout, rede) e para o
 * "assistant message prefill" (após reconstruir o histórico). Até 2 tentativas extras,
 * com backoff de ~1s e ~3s. Só depois disso o erro sobe e vira auto-handoff.
 * Erros de auth/config (401/403/400 em geral) não entram aqui.
 */
export const MODEL_RETRY_DELAYS_MS = [1_000, 3_000] as const
const MAX_MODEL_RETRIES = MODEL_RETRY_DELAYS_MS.length
/** Orçamento total default quando o chamador não informa `deadlineAt`. */
const DEFAULT_PROCESSING_BUDGET_MS = 240_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Converte formatação Markdown para WhatsApp.
 * Executado após a resposta do LLM (zero tokens extras).
 *
 * Markdown → WhatsApp:
 * - **texto** → *texto* (negrito)
 * - __texto__ → *texto* (negrito alternativo)
 * - ~~texto~~ → ~texto~ (riscado)
 * - [texto](url) → texto (url) ou só url se forem iguais
 */
function convertMarkdownToWhatsApp(text: string): string {
  return text
    // **texto** ou __texto__ → *texto* (negrito)
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '*$1*')
    // ~~texto~~ → ~texto~ (riscado)
    .replace(/~~(.+?)~~/g, '~$1~')
    // [texto](url) → converte links Markdown
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, linkText, url) => {
      // Se o texto é basicamente a URL (com ou sem protocolo), só retorna a URL
      const cleanText = linkText.replace(/^https?:\/\//, '').replace(/\/$/, '')
      const cleanUrl = url.replace(/^https?:\/\//, '').replace(/\/$/, '')
      if (cleanText === cleanUrl || linkText === url) {
        return url
      }
      // Senão, retorna "texto: url"
      return `${linkText}: ${url}`
    })
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Diagnóstico de uma tentativa de generateText. SÓ metadados estruturais —
 * nunca texto da conversa, argumentos de tools ou dados do contato.
 */
export interface RespondAttemptDiagnostic {
  /** 'auto' = toolChoice auto (normal/retry); 'forced' = respond forçada. */
  kind: 'auto' | 'forced'
  /** finishReason do generateText ('error' quando a chamada lançou exceção). */
  finishReason: string
  stepCount: number
  /** Nomes das tools chamadas, por step (nomes fora da lista registrada viram 'unknown'). */
  toolCallsPerStep: string[][]
  /** finishReason de cada step. */
  stepFinishReasons: string[]
  /** Nº de chamadas de tool com input inválido / tool-error, por step. */
  toolErrorsPerStep: number[]
  /** Se algum step devolveu texto livre (o texto em si NÃO é registrado). */
  hadText: boolean
  respondCalled: boolean
  /** Classe do erro do provider quando a chamada lançou (ex.: 'fatal', 'transient'). */
  errorKind?: string
}

export interface RespondDiagnostics {
  attempts: RespondAttemptDiagnostic[]
  /** Como o turno terminou após o modelo não chamar respond na 1ª tentativa. */
  outcome: 'respond-on-retry' | 'step-text-fallback' | 'forced-respond' | 'failed'
  forcedToolSupported: boolean
  /** Por que a tentativa forçada não rodou (quando não rodou). */
  forcedSkippedReason?: 'unsupported-provider' | 'deadline' | 'not-needed'
}

const SAFE_TOKEN_RE = /^[a-z0-9_-]{1,40}$/i

function safeToken(value: unknown, fallback = 'unknown'): string {
  return typeof value === 'string' && SAFE_TOKEN_RE.test(value) ? value : fallback
}

interface StepLike {
  text?: string
  finishReason?: string
  toolCalls?: Array<{ toolName?: string; invalid?: boolean }>
  content?: Array<{ type?: string }>
}

/**
 * Texto livre que o modelo devolveu em QUALQUER step (não só o último).
 * Prefere `result.text` (último step); senão, o último step com texto não vazio.
 */
export function extractStepText(result: { text?: string; steps?: StepLike[] }): string {
  if (result.text?.trim()) return result.text
  const steps = result.steps ?? []
  for (let i = steps.length - 1; i >= 0; i--) {
    const text = steps[i]?.text
    if (text?.trim()) return text
  }
  return ''
}

/** Resume uma tentativa para o metadata (sem conteúdo). */
export function summarizeAttempt(
  result: { text?: string; finishReason?: string; steps?: StepLike[] },
  opts: { kind: 'auto' | 'forced'; knownTools: string[]; respondCalled: boolean }
): RespondAttemptDiagnostic {
  const steps = result.steps ?? []
  const known = new Set(opts.knownTools)
  return {
    kind: opts.kind,
    finishReason: safeToken(result.finishReason),
    stepCount: steps.length,
    toolCallsPerStep: steps.map((step) =>
      (step.toolCalls ?? []).map((tc) => (typeof tc.toolName === 'string' && known.has(tc.toolName) ? tc.toolName : 'unknown'))
    ),
    stepFinishReasons: steps.map((step) => safeToken(step.finishReason)),
    // Input inválido gera toolCall `invalid` E um part `tool-error`: usa o maior para não contar 2×
    toolErrorsPerStep: steps.map((step) =>
      Math.max(
        (step.toolCalls ?? []).filter((tc) => tc.invalid === true).length,
        (step.content ?? []).filter((part) => part?.type === 'tool-error').length
      )
    ),
    hadText: extractStepText(result).trim().length > 0,
    respondCalled: opts.respondCalled,
  }
}

async function persistAILog(data: {
  conversationId: string
  agentId: string
  messageIds: string[]
  input: string
  output: SupportResponse | null
  latencyMs: number
  error: string | null
  modelUsed: string
  /** Diagnóstico de "não chamou respond" (sem conteúdo da conversa). */
  respondDiagnostics?: RespondDiagnostics
}): Promise<string | undefined> {
  try {
    const supabase = getSupabaseAdmin()
    if (!supabase) {
      console.error('[chat-agent] Supabase admin client not available')
      return undefined
    }
    const { data: log, error } = await supabase
      .from('ai_agent_logs')
      .insert({
        conversation_id: data.conversationId,
        ai_agent_id: data.agentId,
        input_message: data.input,
        output_message: data.output?.message || null,
        response_time_ms: data.latencyMs,
        model_used: data.modelUsed,
        tokens_used: null,
        sources_used: data.output?.sources || null,
        error_message: data.error,
        metadata: {
          messageIds: data.messageIds,
          sentiment: data.output?.sentiment,
          confidence: data.output?.confidence,
          shouldHandoff: data.output?.shouldHandoff,
          handoffReason: data.output?.handoffReason,
          ...(data.respondDiagnostics ? { respondDiagnostics: data.respondDiagnostics } : {}),
        },
      })
      .select('id')
      .single()

    if (error) {
      console.error('[chat-agent] Failed to persist log:', error)
      return undefined
    }
    return log?.id
  } catch (err) {
    console.error('[chat-agent] Log error:', err)
    return undefined
  }
}

// =============================================================================
// Main Function
// =============================================================================

export async function processChatAgent(
  config: SupportAgentConfig
): Promise<SupportAgentResult> {
  const { agent, conversation, messages } = config
  const startTime = Date.now()
  const deadlineAt = config.deadlineAt ?? startTime + DEFAULT_PROCESSING_BUDGET_MS

  // Guard de prefill: o histórico enviado ao modelo precisa terminar numa mensagem do
  // usuário. Se a última mensagem é do bot (job duplicado/atrasado rodando depois que a
  // resposta já saiu), não há turno do usuário pendente — pula a IA sem handoff e sem
  // resposta. (Claude via OpenCode Go rejeitaria com "assistant message prefill".)
  const aiMessages: AIChatMessage[] = toAIChatMessages(messages.slice(-10))
  if (!endsWithUserMessage(aiMessages)) {
    console.log(
      `[chat-agent] ⏭️ Skipping AI call: history ends with ${aiMessages.length === 0 ? 'no conversational message' : 'an assistant message'} (no pending user message) — conversation=${conversation.id}, messages=${messages.length}`
    )
    return { success: true, skipped: true, skipReason: 'no-pending-user-message', latencyMs: Date.now() - startTime }
  }

  // Dynamic imports - required for background execution context
  const { generateText, tool, stepCountIs } = await import('ai')
  const { withDevTools } = await import('@/lib/ai/devtools')
  const {
    findRelevantContent,
    hasIndexedContent,
    buildEmbeddingConfigFromAgent,
    buildRerankConfigFromAgent,
    resolveEmbeddingApiKeyForAgent,
  } = await import('@/lib/ai/rag-store')

  // Setup message context
  // Quando o usuário mandou várias mensagens em sequência (burst), TODAS as inbound
  // ainda não respondidas compõem o "input" (RAG, memória, log). A última continua
  // sendo usada para reação/quote.
  const lastUserMessage = messages.filter((m) => m.direction === 'inbound').slice(-1)[0]
  const pendingUserMessages = selectPendingInboundMessages(messages)
  const inputText =
    pendingUserMessages.length > 0
      ? pendingUserMessages.map((m) => m.content).filter(Boolean).join('\n')
      : lastUserMessage?.content || ''
  const messageIds = messages.map((m) => m.id)

  // =======================================================================
  // MEM0: Fetch relevant memories (graceful degradation)
  // =======================================================================
  const { fetchRelevantMemories, saveInteractionMemory, isMem0EnabledAsync } = await import('@/lib/ai/mem0-client')

  let memoryContext = { systemPromptAddition: '', memoryCount: 0 }
  let mem0Enabled = false
  try {
    mem0Enabled = await isMem0EnabledAsync()
    if (mem0Enabled) {
      console.log(`[chat-agent] Mem0 enabled, fetching memories for ${conversation.phone}...`)
      memoryContext = await fetchRelevantMemories(inputText, {
        user_id: conversation.phone,
        agent_id: agent.id,
      })
      if (memoryContext.memoryCount > 0) {
        console.log(`[chat-agent] Found ${memoryContext.memoryCount} memories`)
      }
    } else {
      console.log(`[chat-agent] Mem0 disabled (configure mem0_enabled e mem0_api_key nas settings)`)
    }
  } catch (mem0Error) {
    // Falha no Mem0 não deve derrubar o agente — continua sem memória
    console.warn(`[chat-agent] Mem0 unavailable (degradação graceful):`, mem0Error instanceof Error ? mem0Error.message : mem0Error)
    mem0Enabled = false
  }

  // Obter configuração de provider direto (Google / OpenAI / OpenCode Go)
  const directConfig = await getAiDirectConfig()
  if (!directConfig.googleApiKey && !directConfig.openaiApiKey && !directConfig.opencodeGoApiKey && !directConfig.openrouterApiKey && !directConfig.openaiCompatibleApiKey) {
    return {
      success: false,
      error: 'Nenhuma chave de API configurada. Acesse Configurações → IA.',
      latencyMs: Date.now() - startTime,
    }
  }

  // Criar instância do modelo com a chave do usuário.
  // O provider é SEMPRE explícito (directConfig.provider) — não há detecção por id
  // de modelo, então `claude-haiku-5-5` via OpenCode Go vai para o OpenCode Go.
  // `modelId` é o id efetivamente usado (OpenCode Go normaliza ids de outros providers).
  let rawModel
  let modelId: string
  let provider: string
  try {
    const direct = await createDirectModel(directConfig, agent.model, {
      sessionId: conversation?.id ? `smartzap-${conversation.id}` : undefined,
    })
    rawModel = direct.model
    modelId = direct.modelId
    provider = direct.provider
  } catch (modelError) {
    return {
      success: false,
      error: modelError instanceof Error ? modelError.message : 'Falha ao criar modelo de IA',
      latencyMs: Date.now() - startTime,
    }
  }

  const model = await withDevTools(rawModel, { name: `agente:${agent.name}` })
  // Modelos que rejeitam `temperature` (Claude 5.x+) recebem undefined → campo omitido.
  const temperature = resolveTemperature(modelId, agent.temperature)
  // Nível de raciocínio (Gemini 3.x): undefined para os demais → payload inalterado
  const providerOptions = resolveProviderOptions(modelId, agent.reasoning_level)
  const maxOutputTokens = resolveMaxOutputTokens(modelId, agent.reasoning_level, agent.max_tokens ?? DEFAULT_MAX_TOKENS)
  // Com nível de raciocínio a resposta pode levar minutos: cada tentativa usa o tempo
  // restante até o deadline em vez do teto de 90s (ver attempt-budget.ts).
  const longRunning = resolveReasoningLevel(modelId, agent.reasoning_level) !== null
  console.log(`[chat-agent] Using ${directConfig.provider}/${modelId}${temperature === undefined ? ' (temperature omitida: modelo não suporta)' : ''}`)

  // Check if agent has indexed content in pgvector
  let hasKnowledgeBase = false
  try {
    hasKnowledgeBase = await hasIndexedContent(agent.id)
  } catch (ragError) {
    // Falha no pgvector não deve derrubar o agente — continua sem RAG
    console.warn(`[chat-agent] pgvector check unavailable (degradação graceful):`, ragError instanceof Error ? ragError.message : ragError)
  }

  console.log(`[chat-agent] Processing: model=${modelId}, hasKnowledgeBase=${hasKnowledgeBase}`)
  console.log(`[chat-agent] Total messages received: ${messages.length}`)
  console.log(`[chat-agent] Last user message: "${inputText.slice(0, 100)}..."`)

  let response: SupportResponse | undefined
  let error: string | null = null
  let sources: Array<{ title: string; content: string }> | undefined
  // Diagnóstico quando o modelo não chama `respond` (vai para metadata do ai_agent_logs)
  const attemptDiagnostics: RespondAttemptDiagnostic[] = []
  let respondDiagnostics: RespondDiagnostics | undefined

  try {
    // =======================================================================
    // TOOL-BASED RAG: LLM decides when to search
    // =======================================================================

    // Define respond tool (required for structured output)
    // Schema é dinâmico baseado em handoff_enabled
    const handoffEnabled = agent.handoff_enabled ?? true // default true para compatibilidade

    // Build system prompt: base + contact context + handoff instructions + memory context
    let systemPrompt = agent.system_prompt

    // Adiciona contexto do contato (nome, email)
    const { contactData } = config
    if (contactData && (contactData.name || contactData.email)) {
      const contactLines: string[] = []
      if (contactData.name) contactLines.push(`- Nome: ${contactData.name}`)
      if (contactData.email) contactLines.push(`- Email: ${contactData.email}`)
      if (contactData.created_at) {
        const date = new Date(contactData.created_at).toLocaleDateString('pt-BR')
        contactLines.push(`- Cliente desde: ${date}`)
      }
      systemPrompt += `\n\n## Contexto do Contato\n${contactLines.join('\n')}`
    }

    // Adiciona instruções de handoff se habilitado e configurado
    if (handoffEnabled && agent.handoff_instructions) {
      systemPrompt += `\n\n## Transferência para Humano\n${agent.handoff_instructions}`
    }

    // Adiciona contexto de memória (Mem0) se disponível
    if (memoryContext.systemPromptAddition) {
      systemPrompt += `\n\n${memoryContext.systemPromptAddition}`
    }

    // Obrigatório: a resposta final ao cliente SÓ vale se passar pela tool respond.
    // Modelos com toolChoice=auto às vezes respondem em texto puro após RAG.
    systemPrompt += `\n\n## Formato de saída (obrigatório)
- Toda resposta final ao cliente DEVE ser enviada pela tool \`respond\`.
- Nunca responda só em texto livre: sempre chame \`respond\` com o campo \`message\`.
- Se usar outras tools (busca, reação, etc.), chame \`respond\` em seguida com a resposta final.
- Se não souber algo, ainda assim chame \`respond\` com uma resposta honesta e útil.`

    // Instruções de RAG + pré-busca quando o agente tem base de conhecimento
    if (hasKnowledgeBase) {
      systemPrompt += `\n\n## Base de conhecimento (RAG) — OBRIGATÓRIO
Você TEM acesso à base oficial (site + documentos) via tool \`searchKnowledgeBase\`.
- Chame \`searchKnowledgeBase\` ANTES de responder quando o cliente perguntar sobre fatos que podem estar na base: produtos, opções, preços/valores, regras, critérios, prazos, horários, links, "como funciona", etc.
- Fluxo esperado: \`searchKnowledgeBase\` → depois \`respond\` (isso conta como UMA resposta; não pule a busca).
- Use os trechos encontrados (incluindo URLs) na resposta, em linguagem de WhatsApp (curta).
- NÃO diga que "não tem acesso" se a busca retornou conteúdo útil.
- Se a busca não achar nada útil, aí sim diga com honestidade e ofereça conectar a um atendente.`

      // Pré-busca: modelos com toolChoice=auto (ex.: DeepSeek) às vezes ignoram a tool.
      // Se a mensagem parece factual, injeta trechos já buscados para o LLM usar.
      if (shouldPrefetchKnowledge(inputText)) {
        try {
          const embeddingKeyResult = await resolveEmbeddingApiKeyForAgent(agent)
          if (embeddingKeyResult.apiKey) {
            const embeddingConfig = buildEmbeddingConfigFromAgent(agent, embeddingKeyResult.apiKey)
            const rerankConfig = await buildRerankConfigFromAgent(agent)
            const prefetchHits = await findRelevantContent({
              agentId: agent.id,
              query: inputText,
              embeddingConfig,
              rerankConfig,
              topK: agent.rag_max_results || 5,
              threshold: Math.min(agent.rag_similarity_threshold || 0.5, 0.45),
            })
            if (prefetchHits.length > 0) {
              sources = prefetchHits.map((r, i) => ({
                title: `Fonte ${i + 1}`,
                content: r.content.slice(0, 200) + '...',
              }))
              const prefetchText = prefetchHits.map((r, i) => `[${i + 1}] ${r.content}`).join('\n\n')
              systemPrompt += `\n\n## Trechos da base (já buscados para esta mensagem)
Use estes trechos na resposta. Se precisar refinar, ainda pode chamar \`searchKnowledgeBase\`.

${prefetchText}`
              console.log(`[chat-agent] Prefetch RAG: ${prefetchHits.length} chunks for "${inputText.slice(0, 80)}..."`)
            } else {
              console.log(`[chat-agent] Prefetch RAG: 0 chunks for "${inputText.slice(0, 80)}..."`)
            }
          }
        } catch (prefetchError) {
          console.error('[chat-agent] Prefetch RAG failed:', prefetchError)
        }
      }
    }

    const responseSchema = getResponseSchema(handoffEnabled)

    console.log(`[chat-agent] Handoff enabled: ${handoffEnabled}`)

    // Flags de estado
    let hasResponded = false
    let shouldQuoteUserMessage = false // Setado pelo tool quoteMessage

    const respondTool = tool({
      description: 'Envia uma resposta estruturada ao usuário. Use APENAS quando tiver a resposta final. NÃO use para respostas parciais.',
      inputSchema: responseSchema,
      execute: async (params) => {
        const handoffParams = params as { shouldHandoff?: boolean }
        // Converte Markdown → WhatsApp (zero tokens extras, só post-processing)
        const formattedMessage = convertMarkdownToWhatsApp(params.message)
        response = {
          ...params,
          message: formattedMessage,
          shouldHandoff: handoffParams.shouldHandoff ?? false,
          sources: sources || params.sources,
          shouldQuoteUserMessage, // Inclui a flag setada pelo tool quoteMessage
        }
        hasResponded = true // Marca que já respondeu
        return { success: true, message: formattedMessage }
      },
    })

    // Knowledge base search tool - only created if agent has indexed content
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let searchKnowledgeBaseTool: any = undefined

    if (hasKnowledgeBase) {
      // Resolve a chave do provider de EMBEDDING (não a do LLM de chat, ex.: OpenCode Go)
      const embeddingKeyResult = await resolveEmbeddingApiKeyForAgent(agent)
      if (!embeddingKeyResult.apiKey) {
        console.error(
          `[chat-agent] Knowledge base exists but ${embeddingKeyResult.providerLabel} API key is missing — RAG tool disabled`
        )
      }

      searchKnowledgeBaseTool = embeddingKeyResult.apiKey
        ? tool({
        description: 'Busca informações na base de conhecimento do agente (site + documentos indexados). Chame ANTES de responder perguntas factuais ou de dizer que não tem acesso.',
        inputSchema: z.object({
          query: z.string().describe('A pergunta ou termos de busca para encontrar informações relevantes'),
        }),
        execute: async ({ query }) => {
          console.log(`[chat-agent] LLM requested knowledge search: "${query.slice(0, 100)}..."`)
          const ragStartTime = Date.now()

          // Build configs — chave do provider de EMBEDDING, não do LLM de chat
          const embeddingConfig = buildEmbeddingConfigFromAgent(agent, embeddingKeyResult.apiKey!)
          const rerankConfig = await buildRerankConfigFromAgent(agent)

          // Search
          const relevantContent = await findRelevantContent({
            agentId: agent.id,
            query,
            embeddingConfig,
            rerankConfig,
            topK: agent.rag_max_results || 5,
            // Floor 0.45: threshold alto às vezes esconde hits úteis em sites ruidosos
            threshold: Math.min(agent.rag_similarity_threshold || 0.5, 0.45),
          })

          console.log(`[chat-agent] RAG search completed in ${Date.now() - ragStartTime}ms, found ${relevantContent.length} chunks`)

          if (relevantContent.length === 0) {
            return { found: false, message: 'Nenhuma informação relevante encontrada na base de conhecimento.' }
          }

          // Track sources for logging
          sources = relevantContent.map((r, i) => ({
            title: `Fonte ${i + 1}`,
            content: r.content.slice(0, 200) + '...',
          }))

          // Return formatted content for LLM to use
          const contextText = relevantContent
            .map((r, i) => `[${i + 1}] ${r.content}`)
            .join('\n\n')

          return {
            found: true,
            content: contextText,
            sourceCount: relevantContent.length,
          }
        },
      })
        : undefined
    }

    // Build tools object
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tools: Record<string, any> = { respond: respondTool }
    if (searchKnowledgeBaseTool) {
      tools.searchKnowledgeBase = searchKnowledgeBaseTool
    }

    // Booking Flow tool - only created if agent has booking tool enabled
    if (agent.booking_tool_enabled) {
      console.log(`[chat-agent] 📅 Booking tool is enabled, checking prerequisites...`)
      const { sendBookingFlow, checkBookingPrerequisites, BOOKING_TOOL_DESCRIPTION } = await import('@/lib/ai/tools/booking-tool')

      // Check if prerequisites are met (async check)
      const prereqs = await checkBookingPrerequisites()
      console.log(`[chat-agent] 📅 Prerequisites check: ready=${prereqs.ready}, missing=${prereqs.missing.join(', ') || 'none'}`)

      if (prereqs.ready) {
        const sendBookingFlowTool = tool({
          description: BOOKING_TOOL_DESCRIPTION,
          // Schema com campo opcional - alguns providers não lidam bem com schemas vazios
          inputSchema: z.object({
            confirm: z.boolean().optional().describe('Confirmação para enviar o formulário de agendamento (sempre true)')
          }),
          execute: async () => {
            console.log(`[chat-agent] 📅 LLM requested booking flow for: ${conversation.phone}`)
            const result = await sendBookingFlow(conversation.phone)

            if (result.success) {
              console.log(`[chat-agent] 📅 Booking flow sent successfully: ${result.messageId}`)
              return {
                sent: true,
                message: 'Formulário de agendamento enviado com sucesso. O cliente verá os horários disponíveis.',
              }
            }
            console.log(`[chat-agent] 📅 Failed to send booking flow: ${result.error}`)
            return {
              sent: false,
              message: `Não foi possível enviar o formulário: ${result.error}`,
            }
          },
        })
        tools.sendBookingFlow = sendBookingFlowTool
        console.log(`[chat-agent] 📅 Booking tool added to tools list`)
      } else {
        console.log(`[chat-agent] ⚠️ Booking tool enabled but prerequisites not met: ${prereqs.missing.join(', ')}`)
      }
    }

    // Reaction tool - allows the agent to react to user messages with emojis
    // Only available if: 1) we have the user's message ID, 2) agent allows reactions
    const allowReactions = agent.allow_reactions !== false // default true
    const allowQuotes = agent.allow_quotes !== false // default true

    if (lastUserMessage?.whatsapp_message_id && allowReactions) {
      const { sendReaction } = await import('@/lib/whatsapp-send')

      const reactToMessageTool = tool({
        description: 'Reage à mensagem do usuário com um emoji. A reação aparece grudada na mensagem dele como feedback visual instantâneo.',
        inputSchema: z.object({
          emoji: z.string().describe('O emoji para reagir à mensagem do usuário'),
        }),
        execute: async ({ emoji }) => {
          console.log(`[chat-agent] 😀 LLM requested reaction: ${emoji} on message ${lastUserMessage.whatsapp_message_id}`)

          const result = await sendReaction({
            to: conversation.phone,
            messageId: lastUserMessage.whatsapp_message_id!,
            emoji,
          })

          if (result.success) {
            console.log(`[chat-agent] 😀 Reaction sent successfully`)
            return { reacted: true, emoji }
          }

          console.log(`[chat-agent] 😀 Reaction failed: ${result.error}`)
          return { reacted: false, error: result.error }
        },
      })

      tools.reactToMessage = reactToMessageTool
      console.log(`[chat-agent] 😀 Reaction tool added to tools list`)
    } else if (!allowReactions) {
      console.log(`[chat-agent] 😀 Reaction tool disabled by agent settings`)
    } else {
      console.log(`[chat-agent] ⚠️ Reaction tool not available: no whatsapp_message_id on last user message`)
    }

    // Quote Message tool - allows the agent to quote/reply to the user's message
    if (lastUserMessage?.whatsapp_message_id && allowQuotes) {
      const quoteMessageTool = tool({
        description: 'Faz a resposta aparecer como citação da mensagem do usuário (reply). Use para destacar que está respondendo diretamente a algo específico que o usuário disse.',
        inputSchema: z.object({
          reason: z.string().optional().describe('Motivo opcional para citar a mensagem'),
        }),
        execute: async ({ reason }) => {
          console.log(`[chat-agent] 💬 LLM requested to quote user message${reason ? `: ${reason}` : ''}`)
          shouldQuoteUserMessage = true
          return { willQuote: true, reason }
        },
      })

      tools.quoteMessage = quoteMessageTool
      console.log(`[chat-agent] 💬 Quote tool added to tools list`)
    } else if (!allowQuotes) {
      console.log(`[chat-agent] 💬 Quote tool disabled by agent settings`)
    }

    // Determina se precisa de multi-step (mais de uma tool além de respond)
    const hasMultipleTools = Object.keys(tools).length > 1
    console.log(`[chat-agent] Generating response with tools: ${Object.keys(tools).join(', ')}, multiStep: ${hasMultipleTools}`)

    // Generate with multi-step support when we have multiple tools
    // Condição de parada: para assim que respond for chamado OU após 3 steps
    const stopCondition = () => {
      if (hasResponded) {
        console.log(`[chat-agent] 🛑 Stopping: respond tool was called`)
        return true
      }
      return false
    }

    console.log(`[chat-agent] 🚀 Calling generateText...`)
    const startGenerate = Date.now()

    // =======================================================================
    // RETRY LOOP: Tenta novamente se LLM não chamar respond tool
    // Issue #8992: toolChoice: 'required' não é garantia, LLM pode retornar texto puro
    // Solução: retry com prompt reforçado até MAX_TOOL_RETRIES tentativas
    // =======================================================================
    let retryCount = 0
    let lastLLMText = '' // Guarda texto que o LLM gerou sem chamar tool
    // Retries por erro TRANSITÓRIO do provider (orçamento compartilhado entre as iterações)
    let modelRetries = 0

    /**
     * Chama generateText com retry/backoff para erros transitórios do provider.
     * - prefill (400): reconstrói o histórico (remove assistente no fim) e tenta de novo;
     *   se não sobrar mensagem do usuário, devolve `skipped` (nada a responder).
     * - transient (5xx/429/timeout/rede): espera ~1s, depois ~3s, e tenta de novo.
     * - fatal (auth/config): sobe imediatamente.
     * O retry interno do AI SDK fica desligado (maxRetries: 0) para a política ser esta.
     */
    const callModelWithRetry = async (
      currentSystemPrompt: string,
      initialMessages: AIChatMessage[],
      opts: { forceRespond?: boolean } = {}
    ): Promise<{ skipped: true } | { skipped: false; result: Awaited<ReturnType<typeof generateText>> }> => {
      let currentMessages = initialMessages

      for (;;) {
        // Timeout AbortController - previne que chamadas de IA fiquem penduradas.
        // Curta: no máximo 90s, limitado ao deadline. Longa (raciocínio): todo o tempo restante.
        const attemptTimeoutMs = computeAttemptTimeoutMs({ longRunning, deadlineAt, now: Date.now() })
        const abortController = new AbortController()
        const timeoutId = setTimeout(() => {
          console.error(`[chat-agent] ⏱️ AI call timed out after ${attemptTimeoutMs}ms`)
          abortController.abort()
        }, attemptTimeoutMs)

        try {
          const result = await generateText({
            model,
            system: currentSystemPrompt,
            messages: currentMessages,
            // Tentativa forçada: só a tool respond, obrigatória, em um único step.
            tools: opts.forceRespond ? { respond: respondTool } : tools,
            // OpenCode Go / DeepSeek falha com tool_choice=required ("Upstream request failed").
            // 'auto' ainda chama respond via system prompt + schema das tools; o retry loop
            // abaixo cobre o caso raro de o LLM devolver texto sem chamar a tool. A forma
            // forçada só é usada quando supportsForcedToolChoice(provider, modelId).
            toolChoice: opts.forceRespond ? { type: 'tool', toolName: 'respond' } : 'auto',
            // Para quando respond for chamado OU após 5 steps (busca/reação + respond)
            stopWhen: opts.forceRespond
              ? stepCountIs(1)
              : (event) => stopCondition() || stepCountIs(5)(event),
            temperature,
            maxOutputTokens,
            providerOptions,
            abortSignal: abortController.signal,
            // Retry é responsabilidade de callModelWithRetry (política única e previsível)
            maxRetries: 0,
          })
          clearTimeout(timeoutId)
          return { skipped: false, result }
        } catch (genError) {
          clearTimeout(timeoutId)
          const elapsed = Date.now() - startGenerate
          const timedOut = abortController.signal.aborted
          const kind = classifyModelError(genError, { timedOut })
          const errorLabel = timedOut ? `timeout após ${attemptTimeoutMs}ms` : describeModelError(genError).slice(0, 300)

          console.error(`[chat-agent] ❌ generateText failed after ${elapsed}ms (${kind}): ${errorLabel}`)

          if (kind === 'prefill') {
            // Garante que o histórico termina numa mensagem do usuário antes de repetir
            const rebuilt = trimTrailingAssistantMessages(currentMessages)
            if (rebuilt.length === 0) {
              console.log(`[chat-agent] ⏭️ Prefill rejected and no pending user message remains — skipping AI call`)
              return { skipped: true }
            }
            if (rebuilt.length !== currentMessages.length) {
              console.log(`[chat-agent] ✂️ Rebuilt history: dropped ${currentMessages.length - rebuilt.length} trailing assistant message(s)`)
            }
            currentMessages = rebuilt
          }

          const delayMs = MODEL_RETRY_DELAYS_MS[modelRetries]
          const fitsDeadline =
            delayMs !== undefined &&
            canStartAttempt({ longRunning, deadlineAt, now: Date.now(), delayMs, previousTimedOut: timedOut })

          if (kind === 'fatal' || delayMs === undefined || !fitsDeadline) {
            if (kind !== 'fatal') {
              console.error(
                `[chat-agent] 🛑 Not retrying (${delayMs === undefined ? `retries exhausted: ${modelRetries}/${MAX_MODEL_RETRIES}` : timedOut && longRunning ? 'long attempt used the whole budget' : 'not enough time before deadline'})`
              )
            }
            if (timedOut) throw new Error(`AI call timed out after ${Math.round(attemptTimeoutMs / 1000)}s`)
            throw genError
          }

          modelRetries++
          console.warn(`[chat-agent] 🔁 Model retry ${modelRetries}/${MAX_MODEL_RETRIES} in ${delayMs}ms (${kind})`)
          await sleep(delayMs)
        }
      }
    }

    while (!hasResponded && retryCount <= MAX_TOOL_RETRIES) {
      // Retry por "não chamou respond" só se ainda couber uma tentativa inteira; senão
      // segue para o fallback (texto já gerado) em vez de estourar o limite da função.
      if (retryCount > 0 && !canStartAttempt({ longRunning, deadlineAt, now: Date.now() })) {
        console.warn(`[chat-agent] 🛑 Skipping respond-tool retry ${retryCount}/${MAX_TOOL_RETRIES}: not enough time before deadline`)
        break
      }
      // Se é retry, adiciona instrução reforçada ao system prompt
      let currentSystemPrompt = systemPrompt
      // Usa cópia do array base para não acumular contexto de retries entre iterações
      let currentMessages: AIChatMessage[] = [...aiMessages]
      if (retryCount > 0) {
        console.log(`[chat-agent] 🔄 Retry ${retryCount}/${MAX_TOOL_RETRIES} - LLM não chamou respond tool`)
        currentSystemPrompt += `\n\n## INSTRUÇÃO CRÍTICA\nVocê DEVE chamar a tool "respond" para enviar sua resposta. NÃO responda com texto direto. Use a tool respond com message, sentiment e confidence.`

        // Adiciona o texto anterior como contexto na CÓPIA, sem mutar o array original
        if (lastLLMText) {
          currentMessages = [
            ...currentMessages,
            {
              role: 'assistant' as const,
              content: lastLLMText,
            },
            {
              role: 'user' as const,
              content: '[SISTEMA] Você precisa usar a tool "respond" para enviar sua resposta. Reformule sua resposta anterior usando a tool.',
            },
          ]
        }
      }

      const outcome = await callModelWithRetry(currentSystemPrompt, currentMessages)
      if (outcome.skipped) {
        return {
          success: true,
          skipped: true,
          skipReason: 'no-pending-user-message',
          latencyMs: Date.now() - startTime,
        }
      }
      const { result } = outcome

      const attemptLabel = retryCount === 0 ? '' : ` (retry ${retryCount})`
      console.log(`[chat-agent] ✅ generateText completed${attemptLabel} in ${Date.now() - startGenerate}ms`)
      console.log(`[chat-agent] Steps executed: ${result.steps?.length || 0}`)
      console.log(`[chat-agent] Tool calls: ${JSON.stringify(result.steps?.map(s => s.toolCalls?.map(tc => tc.toolName)).flat().filter(Boolean) || [])}`)
      console.log(`[chat-agent] Finish reason: ${result.finishReason}`)

      // 🔍 DIAGNÓSTICO: Log completo quando finishReason é error
      if (result.finishReason === 'error') {
        console.error(`[chat-agent] 🔴 PROVIDER ERROR DETAILS:`)
        console.error(`[chat-agent] - finishReason: ${result.finishReason}`)
        console.error(`[chat-agent] - text: ${result.text?.slice(0, 200) || 'none'}`)
        console.error(`[chat-agent] - response headers: ${JSON.stringify(result.response?.headers || {})}`)
        console.error(`[chat-agent] - warnings: ${JSON.stringify(result.warnings || [])}`)
        console.error(`[chat-agent] - usage: ${JSON.stringify(result.usage || {})}`)
        // Log raw response se existir
        if (result.response?.body) {
          console.error(`[chat-agent] - raw body available: true`)
        }
        // Log cada step em detalhe
        result.steps?.forEach((step, i) => {
          console.error(`[chat-agent] - Step ${i + 1} details:`, JSON.stringify({
            finishReason: step.finishReason,
            text: step.text?.slice(0, 100),
            toolCalls: step.toolCalls?.length || 0,
            warnings: step.warnings,
          }))
        })
      }

      // Log each step for debugging
      result.steps?.forEach((step, i) => {
        console.log(`[chat-agent] Step ${i + 1}: toolCalls=${step.toolCalls?.map(tc => tc.toolName).join(', ') || 'none'}, text=${step.text?.slice(0, 50) || 'none'}...`)
      })

      attemptDiagnostics.push(
        summarizeAttempt(result, { kind: 'auto', knownTools: Object.keys(tools), respondCalled: hasResponded })
      )

      // Se LLM retornou texto (em QUALQUER step) mas não chamou respond, guarda para retry/fallback.
      // `result.text` é só o texto do último step; texto de steps intermediários também vale.
      const stepText = hasResponded ? '' : extractStepText(result)
      if (stepText.trim()) {
        lastLLMText = stepText
        console.log(`[chat-agent] ⚠️ LLM retornou texto sem chamar respond: "${stepText.slice(0, 100)}..."`)
      }

      retryCount++
    }

    // Última tentativa: sem respond e sem texto aproveitável → força a tool respond
    // (quando o provider suporta e ainda cabe no deadline). Se falhar, segue o caminho antigo.
    const forcedToolSupported = supportsForcedToolChoice(provider, modelId)
    let forcedSkippedReason: RespondDiagnostics['forcedSkippedReason'] = 'not-needed'
    if (!response && !lastLLMText.trim()) {
      if (!forcedToolSupported) {
        forcedSkippedReason = 'unsupported-provider'
        console.warn(`[chat-agent] ⚠️ Forced respond not attempted: provider/model does not support forced tool choice`)
      } else if (!canStartAttempt({ longRunning, deadlineAt, now: Date.now() })) {
        forcedSkippedReason = 'deadline'
        console.warn(`[chat-agent] 🛑 Skipping forced respond attempt: not enough time before deadline`)
      } else {
        forcedSkippedReason = undefined
        console.log(`[chat-agent] 🔒 Forced respond attempt (toolChoice=respond) after ${retryCount} attempt(s) without respond`)
        const forcedPrompt = `${systemPrompt}\n\n## INSTRUÇÃO CRÍTICA\nResponda à última mensagem do cliente chamando a tool "respond" com message, sentiment e confidence.`
        try {
          const forcedOutcome = await callModelWithRetry(forcedPrompt, [...aiMessages], { forceRespond: true })
          if (forcedOutcome.skipped) {
            return {
              success: true,
              skipped: true,
              skipReason: 'no-pending-user-message',
              latencyMs: Date.now() - startTime,
            }
          }
          const forcedResult = forcedOutcome.result
          console.log(`[chat-agent] Forced attempt finish reason: ${forcedResult.finishReason}, responded=${hasResponded}`)
          attemptDiagnostics.push(
            summarizeAttempt(forcedResult, { kind: 'forced', knownTools: ['respond'], respondCalled: hasResponded })
          )
          if (!hasResponded) {
            const forcedText = extractStepText(forcedResult)
            if (forcedText.trim()) lastLLMText = forcedText
          }
        } catch (forcedError) {
          // Falha na tentativa extra não muda o desfecho antigo (erro → handoff pela rota)
          const kind = classifyModelError(forcedError, { timedOut: false })
          console.error(`[chat-agent] ❌ Forced respond attempt failed (${kind}): ${describeModelError(forcedError).slice(0, 300)}`)
          attemptDiagnostics.push({
            kind: 'forced',
            finishReason: 'error',
            stepCount: 0,
            toolCallsPerStep: [],
            stepFinishReasons: [],
            toolErrorsPerStep: [],
            hadText: false,
            respondCalled: false,
            errorKind: kind,
          })
        }
      }
    }

    // Registra diagnóstico sempre que alguma tentativa terminou sem chamar respond
    if (attemptDiagnostics.some((a) => !a.respondCalled)) {
      const forcedSucceeded = attemptDiagnostics.some((a) => a.kind === 'forced' && a.respondCalled)
      respondDiagnostics = {
        attempts: attemptDiagnostics,
        outcome: response
          ? forcedSucceeded
            ? 'forced-respond'
            : 'respond-on-retry'
          : lastLLMText.trim()
            ? 'step-text-fallback'
            : 'failed',
        forcedToolSupported,
        ...(forcedSkippedReason ? { forcedSkippedReason } : {}),
      }
    }

    // Se ainda não respondeu após todos os retries, usa o texto como fallback
    if (!response) {
      if (lastLLMText.trim()) {
        // Fallback: usa o texto que o LLM gerou como resposta
        console.log(`[chat-agent] ⚠️ Fallback: usando texto direto do LLM como resposta`)
        response = {
          message: convertMarkdownToWhatsApp(lastLLMText),
          sentiment: 'neutral',
          confidence: 0.3, // Baixa confiança pois não seguiu o formato
          shouldHandoff: false,
          sources: sources,
        }
      } else {
        console.error(`[chat-agent] ⚠️ No response object after ${retryCount} attempts - respond tool was not called`)
        throw new Error('No response generated - LLM did not call respond tool after retries')
      }
    }

    console.log(`[chat-agent] Response generated: "${response.message.slice(0, 100)}..."`)
    if (sources) {
      console.log(`[chat-agent] Used ${sources.length} knowledge base sources`)
    } else {
      console.log(`[chat-agent] No knowledge base search performed`)
    }

  } catch (err) {
    error = err instanceof Error ? err.message : 'Unknown error'
    // Erro depois de tentativa(s) sem respond (ex.: retry caiu em erro do provider): mantém a evidência
    if (!respondDiagnostics && attemptDiagnostics.some((a) => !a.respondCalled)) {
      respondDiagnostics = {
        attempts: attemptDiagnostics,
        outcome: 'failed',
        forcedToolSupported: supportsForcedToolChoice(provider, modelId),
      }
    }
    console.error('[chat-agent] ❌ Error:', error)
    console.error('[chat-agent] ❌ Full error object:', err)
    console.error('[chat-agent] ❌ Context:', {
      modelId,
      agentId: agent.id,
      agentName: agent.name,
      hasKnowledgeBase,
      messageCount: messages.length,
    })
  }

  const latencyMs = Date.now() - startTime

  // Success case
  if (response) {
    const logId = await persistAILog({
      conversationId: conversation.id,
      agentId: agent.id,
      messageIds,
      input: inputText,
      output: response,
      latencyMs,
      error: null,
      modelUsed: modelId,
      respondDiagnostics,
    })

    // Save interaction to Mem0 (fire-and-forget, não bloqueia resposta)
    if (mem0Enabled) {
      saveInteractionMemory(
        [
          { role: 'user', content: inputText },
          { role: 'assistant', content: response.message },
        ],
        {
          user_id: conversation.phone,
          agent_id: agent.id,
        }
      ).catch((err) => {
        console.warn(`[chat-agent] Failed to save memory: ${err.message}`)
      })
    }

    return { success: true, response, latencyMs, logId }
  }

  // Error case - auto handoff
  const handoffResponse: SupportResponse = {
    message: 'Desculpe, estou com dificuldades técnicas. Vou transferir você para um atendente.',
    sentiment: 'neutral',
    confidence: 0,
    shouldHandoff: true,
    handoffReason: `Erro técnico: ${error}`,
    handoffSummary: `Erro durante processamento. Última mensagem: "${inputText.slice(0, 200)}"`,
  }

  const logId = await persistAILog({
    conversationId: conversation.id,
    agentId: agent.id,
    messageIds,
    input: inputText,
    output: handoffResponse,
    latencyMs,
    error,
    modelUsed: modelId,
    respondDiagnostics,
  })

  return {
    success: false,
    response: handoffResponse,
    error: error || 'Unknown error',
    latencyMs,
    logId,
  }
}
