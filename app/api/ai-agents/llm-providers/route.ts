/**
 * LLM Providers API
 * Retorna quais providers de LLM estão disponíveis (têm API key configurada)
 */

import { NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { AI_PROVIDERS, type AIProvider } from '@/lib/ai/providers'
import { getAiDirectConfig } from '@/lib/ai/ai-center-config'
import { fetchOpenAICompatibleModels, normalizeOpenAICompatibleBaseUrl } from '@/lib/ai/openai-compatible'

// Mapeamento de provider para chave de API na tabela settings
const LLM_API_KEY_MAP: Record<AIProvider, { settingKey: string; envVar: string }> = {
  google: { settingKey: 'google_api_key', envVar: 'GOOGLE_GENERATIVE_AI_API_KEY' },
  openai: { settingKey: 'openai_api_key', envVar: 'OPENAI_API_KEY' },
  opencode_go: { settingKey: 'opencode_go_api_key', envVar: 'OPENCODE_GO_API_KEY' },
  openrouter: { settingKey: 'openrouter_api_key', envVar: 'OPENROUTER_API_KEY' },
  openai_compatible: { settingKey: 'openai_compatible_api_key', envVar: 'OPENAI_COMPATIBLE_API_KEY' },
}

/**
 * GET /api/ai-agents/llm-providers
 * Retorna lista de providers com status de disponibilidade
 */
export async function GET() {
  try {
    const supabase = getSupabaseAdmin()
    if (!supabase) {
      return NextResponse.json(
        { error: 'Supabase not configured' },
        { status: 500 }
      )
    }

    // Busca todas as API keys de LLM de uma vez
    const settingKeys = Object.values(LLM_API_KEY_MAP).map(c => c.settingKey)

    const { data: settings } = await supabase
      .from('settings')
      .select('key, value')
      .in('key', settingKeys)

    // Cria mapa de quais keys existem
    const configuredKeys = new Set(
      settings
        ?.filter(s => s.value && s.value.trim() !== '')
        .map(s => s.key) || []
    )

    // Verifica também env vars
    const availableProviders = AI_PROVIDERS.map(provider => {
      const config = LLM_API_KEY_MAP[provider.id]
      const hasApiKey =
        configuredKeys.has(config.settingKey) ||
        Boolean(process.env[config.envVar])

      return {
        ...provider,
        available: hasApiKey,
        reason: hasApiKey ? null : `API key não configurada`,
      }
    })

    // OpenAI compatível não tem catálogo fixo: lista os modelos do servidor configurado.
    const compatIndex = availableProviders.findIndex((p) => p.id === 'openai_compatible')
    if (compatIndex >= 0 && availableProviders[compatIndex].available) {
      const config = await getAiDirectConfig()
      const baseUrl = normalizeOpenAICompatibleBaseUrl(config.openaiCompatibleBaseUrl)
      let models: Array<{ id: string; name: string }> = []
      if (baseUrl && config.openaiCompatibleApiKey) {
        try {
          models = await fetchOpenAICompatibleModels(baseUrl, config.openaiCompatibleApiKey)
        } catch (error) {
          console.error('[llm-providers] openai_compatible models:', error)
        }
      }
      availableProviders[compatIndex] = {
        ...availableProviders[compatIndex],
        models,
        available: models.length > 0,
        reason: models.length > 0 ? null : 'Servidor sem modelos ou inacessível',
      }
    }

    return NextResponse.json({
      providers: availableProviders,
    })
  } catch (error) {
    console.error('[llm-providers] Error:', error)
    return NextResponse.json(
      { error: 'Erro ao buscar providers' },
      { status: 500 }
    )
  }
}
