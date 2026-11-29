/**
 * Factory única de LanguageModel para os providers diretos (Google / OpenAI / OpenCode Go).
 *
 * Centraliza a escolha de provider + resolução do id de modelo que antes era
 * copiada em cada rota. Garante que:
 * - o provider é SEMPRE o explícito em Configurações → IA (sem detecção por id);
 * - OpenCode Go roteia pelo protocolo certo e normaliza ids de outros providers
 *   (`resolveOpenCodeGoModelId`), devolvendo o id REALMENTE usado em `modelId` —
 *   necessário para decisões por modelo como `resolveTemperature`.
 *
 * Os SDKs são importados dinamicamente: alguns chamadores rodam em contexto de
 * background (webhook com debounce), onde imports estáticos causavam problemas.
 */

import type { LanguageModel } from 'ai'

import type { AiDirectConfig, AiProviderType } from './ai-center-defaults'
import { DEFAULT_MODEL_ID } from './model'
import {
  createOpenCodeGoModel,
  createOpenRouterModel,
  resolveOpenCodeGoModelId,
  resolveOpenRouterModelId,
} from './providers'
import { createOpenAICompatibleModel, normalizeOpenAICompatibleBaseUrl } from './openai-compatible'

export interface DirectModelOptions {
  /** Sessão estável por conversa (OpenCode Go: header `x-opencode-session`). */
  sessionId?: string
}

export interface DirectModel {
  model: LanguageModel
  /** Id de modelo efetivamente enviado ao provider (já resolvido/normalizado). */
  modelId: string
  provider: AiProviderType
}

const PROVIDER_LABELS: Record<AiProviderType, string> = {
  google: 'Google',
  openai: 'OpenAI',
  opencode_go: 'OpenCode Go',
  openrouter: 'OpenRouter',
  openai_compatible: 'OpenAI compatível',
}

/**
 * Cria o modelo para o provider configurado.
 *
 * @param config Configuração de provider direto (`getAiDirectConfig()`).
 * @param requestedModelId Id salvo no agente/chamada; cai em `config.model` → `DEFAULT_MODEL_ID`.
 * @throws Error legível (`Chave <provider> não configurada...`) quando falta a chave do provider ativo.
 */
export async function createDirectModel(
  config: AiDirectConfig,
  requestedModelId?: string | null,
  opts?: DirectModelOptions,
): Promise<DirectModel> {
  const baseModelId = requestedModelId || config.model || DEFAULT_MODEL_ID
  const provider = config.provider

  if (provider === 'opencode_go') {
    if (!config.opencodeGoApiKey) throw missingKeyError(provider)
    const modelId = resolveOpenCodeGoModelId(baseModelId)
    const model = await createOpenCodeGoModel(modelId, config.opencodeGoApiKey, { sessionId: opts?.sessionId })
    return { model, modelId, provider }
  }

  if (provider === 'openrouter') {
    if (!config.openrouterApiKey) throw missingKeyError(provider)
    const modelId = resolveOpenRouterModelId(baseModelId)
    const model = await createOpenRouterModel(modelId, config.openrouterApiKey)
    return { model, modelId, provider }
  }

  if (provider === 'openai_compatible') {
    const baseURL = normalizeOpenAICompatibleBaseUrl(config.openaiCompatibleBaseUrl)
    if (!config.openaiCompatibleApiKey || !baseURL) throw missingKeyError(provider)
    // Ids livres: o servidor define os nomes (ex.: CLI Proxy usa `gemini-2.5-pro`).
    const modelId = baseModelId.trim()
    const model = await createOpenAICompatibleModel(modelId, config.openaiCompatibleApiKey, baseURL)
    return { model, modelId, provider }
  }

  if (provider === 'openai') {
    if (!config.openaiApiKey) throw missingKeyError(provider)
    const modelId = resolveBareModelId(baseModelId, config.model, isOpenAiModelId, 'gpt-4o-mini')
    const { createOpenAI } = await import('@ai-sdk/openai')
    return { model: createOpenAI({ apiKey: config.openaiApiKey })(modelId), modelId, provider }
  }

  if (!config.googleApiKey) throw missingKeyError('google')
  const modelId = resolveBareModelId(baseModelId, config.model, isGoogleModelId, DEFAULT_MODEL_ID)
  const { createGoogleGenerativeAI } = await import('@ai-sdk/google')
  return {
    model: createGoogleGenerativeAI({ apiKey: config.googleApiKey })(modelId),
    modelId,
    provider: 'google',
  }
}

function isGoogleModelId(id: string): boolean {
  return /^gemini-|^gemma-/.test(id)
}

function isOpenAiModelId(id: string): boolean {
  return /^(gpt-|o\d|chatgpt-)/.test(id)
}

/**
 * Garante que o id enviado a Google/OpenAI é desse provider. Um agente salvo com id
 * de outro provider (ex.: `claude-haiku-5-5` do OpenCode Go, `google/…` do OpenRouter)
 * cai no modelo principal configurado e, se ele também não servir, no fallback.
 */
function resolveBareModelId(
  requested: string,
  configModel: string | undefined,
  belongs: (id: string) => boolean,
  fallback: string,
): string {
  const id = requested.trim()
  if (belongs(id)) return id
  const slash = id.indexOf('/')
  if (slash > 0 && belongs(id.slice(slash + 1))) return id.slice(slash + 1)
  if (configModel && belongs(configModel.trim())) return configModel.trim()
  return fallback
}

function missingKeyError(provider: AiProviderType): Error {
  if (provider === 'openai_compatible') {
    return new Error('Chave ou URL do provider OpenAI compatível não configurada. Acesse Configurações → IA.')
  }
  return new Error(`Chave ${PROVIDER_LABELS[provider]} não configurada. Acesse Configurações → IA.`)
}
