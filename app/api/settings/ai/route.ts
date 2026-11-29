import { NextRequest, NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { clearSettingsCache } from '@/lib/ai'
import { DEFAULT_AI_DIRECT, DEFAULT_AI_PROMPTS, DEFAULT_AI_ROUTES } from '@/lib/ai/ai-center-defaults'
import { DEFAULT_OCR_MODEL } from '@/lib/ai/ocr/providers/gemini'
import {
  clearAiCenterCache,
  getAiDirectConfig,
  getAiPromptsConfig,
  getAiRoutesConfig,
  prepareAiDirectUpdate,
  prepareAiPromptsUpdate,
  prepareAiRoutesUpdate,
} from '@/lib/ai/ai-center-config'
import { fetchOpenAICompatibleModels, normalizeOpenAICompatibleBaseUrl } from '@/lib/ai/openai-compatible'

// =============================================================================
// Key validation helpers — verificam autenticação sem fazer chamadas LLM
// =============================================================================

interface ValidationResult {
  valid: boolean
  error?: string
}

async function validateGoogleKey(apiKey: string): Promise<ValidationResult> {
  try {
    const res = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
      { headers: { 'x-goog-api-key': apiKey } }
    )
    if (res.ok) return { valid: true }
    if (res.status === 400 || res.status === 401 || res.status === 403)
      return { valid: false, error: 'Chave Google inválida. Verifique se a chave está correta e ativa.' }
    return { valid: false, error: `Erro ao validar chave Google: HTTP ${res.status}` }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erro desconhecido'
    return { valid: false, error: `Erro ao validar chave Google: ${message}` }
  }
}

async function validateOpenAIKey(apiKey: string): Promise<ValidationResult> {
  try {
    const res = await fetch('https://api.openai.com/v1/models?limit=1', {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    if (res.ok) return { valid: true }
    if (res.status === 401) return { valid: false, error: 'Chave OpenAI inválida. Verifique se a chave está correta e ativa.' }
    if (res.status === 403) return { valid: false, error: 'Acesso negado. A chave pode estar desativada.' }
    if (res.status === 429) return { valid: false, error: 'Quota excedida. Verifique seu plano OpenAI.' }
    return { valid: false, error: `Erro ao validar chave OpenAI: HTTP ${res.status}` }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erro desconhecido'
    return { valid: false, error: `Erro ao validar chave OpenAI: ${message}` }
  }
}

async function validateOpenRouterKey(apiKey: string): Promise<ValidationResult> {
  try {
    // GET /key devolve os dados da chave (200) sem gastar crédito.
    const res = await fetch('https://openrouter.ai/api/v1/key', {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    if (res.ok) return { valid: true }
    if (res.status === 401 || res.status === 403)
      return { valid: false, error: 'Chave OpenRouter inválida. Verifique se a chave está correta e ativa.' }
    return { valid: false, error: `Erro ao validar chave OpenRouter: HTTP ${res.status}` }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erro desconhecido'
    return { valid: false, error: `Erro ao validar chave OpenRouter: ${message}` }
  }
}

async function validateOpenAICompatible(baseUrl: string, apiKey: string): Promise<ValidationResult> {
  try {
    await fetchOpenAICompatibleModels(baseUrl, apiKey)
    return { valid: true }
  } catch (error) {
    const status = (error as { status?: number }).status
    if (status === 401 || status === 403)
      return { valid: false, error: 'Chave recusada pelo servidor OpenAI compatível. Verifique a chave.' }
    const message = error instanceof Error ? error.message : 'Erro desconhecido'
    return { valid: false, error: `Não consegui acessar ${baseUrl}/models (${message}). Confira a URL e se ela é acessível pela internet.` }
  }
}

function parseJsonSetting<T>(value: string | null, fallback: T): T {
  if (!value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

const getPreview = (key: string) =>
  key ? `${key.substring(0, 4)}...${key.substring(key.length - 4)}` : null

// =============================================================================
// GET — retorna configuração atual de IA
// =============================================================================

export async function GET() {
  try {
    const { data, error } = await supabase.admin
      ?.from('settings')
      .select('key, value')
      .in('key', [
        'ai_direct',
        'google_api_key',
        'openai_api_key',
        'opencode_go_api_key',
        'openrouter_api_key',
        'openai_compatible_api_key',
        'openai_compatible_base_url',
        'ai_routes',
        'ai_prompts',
        'ocr_gemini_model',
        'strategyMarketing',
        'strategyUtility',
        'strategyBypass',
      ]) || { data: null, error: null }

    if (error) console.error('Supabase error:', error)

    const settingsMap = new Map(data?.map((s) => [s.key, s.value]) || [])

    const directRaw = parseJsonSetting(
      settingsMap.get('ai_direct') as string | null,
      DEFAULT_AI_DIRECT
    )
    const direct = prepareAiDirectUpdate(directRaw)

    const routes = prepareAiRoutesUpdate(
      parseJsonSetting(settingsMap.get('ai_routes') as string | null, DEFAULT_AI_ROUTES)
    )

    const basePrompts = parseJsonSetting(settingsMap.get('ai_prompts') as string | null, {})
    const prompts = prepareAiPromptsUpdate({
      ...basePrompts,
      strategyMarketing: (settingsMap.get('strategyMarketing') as string) || '',
      strategyUtility: (settingsMap.get('strategyUtility') as string) || '',
      strategyBypass: (settingsMap.get('strategyBypass') as string) || '',
    })

    const googleApiKey = (settingsMap.get('google_api_key') as string) || ''
    const openaiApiKey = (settingsMap.get('openai_api_key') as string) || ''
    const opencodeGoApiKey = (settingsMap.get('opencode_go_api_key') as string) || ''
    const openrouterApiKey = (settingsMap.get('openrouter_api_key') as string) || ''
    const compatApiKey = (settingsMap.get('openai_compatible_api_key') as string) || ''
    const compatBaseUrl = (settingsMap.get('openai_compatible_base_url') as string) || ''
    const ocrGeminiModel = (settingsMap.get('ocr_gemini_model') as string) || DEFAULT_OCR_MODEL

    return NextResponse.json({
      provider: direct.provider,
      model: direct.model,
      routes,
      prompts,
      keys: {
        google: {
          isConfigured: !!googleApiKey,
          source: googleApiKey ? 'database' : 'none',
          tokenPreview: googleApiKey ? getPreview(googleApiKey) : null,
        },
        openai: {
          isConfigured: !!openaiApiKey,
          source: openaiApiKey ? 'database' : 'none',
          tokenPreview: openaiApiKey ? getPreview(openaiApiKey) : null,
        },
        opencode_go: {
          isConfigured: !!opencodeGoApiKey,
          source: opencodeGoApiKey ? 'database' : 'none',
          tokenPreview: opencodeGoApiKey ? getPreview(opencodeGoApiKey) : null,
        },
        openrouter: {
          isConfigured: !!openrouterApiKey,
          source: openrouterApiKey ? 'database' : 'none',
          tokenPreview: openrouterApiKey ? getPreview(openrouterApiKey) : null,
        },
        openai_compatible: {
          isConfigured: !!compatApiKey && !!compatBaseUrl,
          source: compatApiKey ? 'database' : 'none',
          tokenPreview: compatApiKey ? getPreview(compatApiKey) : null,
          baseUrl: compatBaseUrl || null,
        },
      },
      ocr: {
        provider: 'gemini',
        geminiModel: ocrGeminiModel,
      },
    })
  } catch (error) {
    console.error('Error fetching AI settings:', error)
    return NextResponse.json({ error: 'Failed to fetch AI settings' }, { status: 500 })
  }
}

// =============================================================================
// POST — salva configuração de IA
// =============================================================================

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const {
      provider,
      model,
      google_api_key,
      openai_api_key,
      opencode_go_api_key,
      openrouter_api_key,
      openai_compatible_api_key,
      openai_compatible_base_url,
      routes,
      prompts,
      ocr_gemini_model,
    } = body

    if (!provider && !model && !google_api_key && !openai_api_key && !opencode_go_api_key && !openrouter_api_key && !openai_compatible_api_key && !routes && !prompts && !ocr_gemini_model) {
      return NextResponse.json({ error: 'At least one field is required' }, { status: 400 })
    }

    const updates: Array<{ key: string; value: string; updated_at: string }> = []
    const now = new Date().toISOString()

    // Salva provider + model em ai_direct (JSON unificado)
    if (provider || model) {
      const current = await getAiDirectConfig()
      const normalized = prepareAiDirectUpdate({
        provider: provider ?? current.provider,
        model: model ?? current.model,
      })
      updates.push({ key: 'ai_direct', value: JSON.stringify(normalized), updated_at: now })
    }

    // Valida e salva chave Google
    if (google_api_key) {
      const result = await validateGoogleKey(google_api_key)
      if (!result.valid) {
        return NextResponse.json({ error: result.error }, { status: 400 })
      }
      updates.push({ key: 'google_api_key', value: google_api_key, updated_at: now })
    }

    // Valida e salva chave OpenAI
    if (openai_api_key) {
      const result = await validateOpenAIKey(openai_api_key)
      if (!result.valid) {
        return NextResponse.json({ error: result.error }, { status: 400 })
      }
      updates.push({ key: 'openai_api_key', value: openai_api_key, updated_at: now })
    }

    // Salva chave OpenCode Go (gateway OpenAI-compatible; sem validação remota —
    // o endpoint só expõe /chat/completions, não há lista de modelos para checar).
    if (opencode_go_api_key) {
      updates.push({ key: 'opencode_go_api_key', value: opencode_go_api_key, updated_at: now })
    }

    // Valida e salva chave OpenRouter
    if (openrouter_api_key) {
      const result = await validateOpenRouterKey(openrouter_api_key)
      if (!result.valid) {
        return NextResponse.json({ error: result.error }, { status: 400 })
      }
      updates.push({ key: 'openrouter_api_key', value: openrouter_api_key, updated_at: now })
    }

    // Valida e salva servidor OpenAI compatível (URL + chave juntos)
    if (openai_compatible_api_key) {
      const baseUrl = normalizeOpenAICompatibleBaseUrl(openai_compatible_base_url)
      if (!baseUrl) {
        return NextResponse.json(
          { error: 'URL inválida. Use https:// (ex.: https://proxy.seudominio.com/v1).' },
          { status: 400 }
        )
      }
      const result = await validateOpenAICompatible(baseUrl, openai_compatible_api_key)
      if (!result.valid) {
        return NextResponse.json({ error: result.error }, { status: 400 })
      }
      updates.push({ key: 'openai_compatible_api_key', value: openai_compatible_api_key, updated_at: now })
      updates.push({ key: 'openai_compatible_base_url', value: baseUrl, updated_at: now })
    }

    // Rotas de IA
    if (routes) {
      const current = await getAiRoutesConfig()
      const normalized = prepareAiRoutesUpdate({ ...current, ...routes })
      updates.push({ key: 'ai_routes', value: JSON.stringify(normalized), updated_at: now })
    }

    // Prompts
    if (prompts) {
      const current = await getAiPromptsConfig()
      const { strategyMarketing, strategyUtility, strategyBypass, ...basePromptsInput } = {
        ...current,
        ...prompts,
      }
      const normalizedBase = {
        utilityGenerationTemplate: basePromptsInput.utilityGenerationTemplate || '',
        utilityJudgeTemplate: basePromptsInput.utilityJudgeTemplate || '',
        flowFormTemplate: basePromptsInput.flowFormTemplate || '',
      }
      updates.push({ key: 'ai_prompts', value: JSON.stringify(normalizedBase), updated_at: now })

      if (prompts.strategyMarketing !== undefined)
        updates.push({ key: 'strategyMarketing', value: strategyMarketing || '', updated_at: now })
      if (prompts.strategyUtility !== undefined)
        updates.push({ key: 'strategyUtility', value: strategyUtility || '', updated_at: now })
      if (prompts.strategyBypass !== undefined)
        updates.push({ key: 'strategyBypass', value: strategyBypass || '', updated_at: now })
    }

    // Modelo OCR Gemini
    if (ocr_gemini_model) {
      updates.push({ key: 'ocr_gemini_model', value: ocr_gemini_model, updated_at: now })
    }

    if (updates.length > 0) {
      const { error } = await supabase.admin
        ?.from('settings')
        .upsert(updates) || { error: new Error('Supabase not configured') }

      if (error) {
        console.error('Supabase error:', error)
        throw new Error('Failed to save to database')
      }
    }

    clearSettingsCache()
    clearAiCenterCache()

    return NextResponse.json({
      success: true,
      message: 'AI configuration saved successfully',
      saved: updates.map((u) => u.key),
    })
  } catch (error) {
    console.error('Error saving AI settings:', error)
    return NextResponse.json({ error: 'Failed to save AI settings' }, { status: 500 })
  }
}

// =============================================================================
// DELETE — remove chave de API de um provider
// =============================================================================

export async function DELETE(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const provider = searchParams.get('provider')

    if (provider !== 'google' && provider !== 'openai' && provider !== 'opencode_go' && provider !== 'openrouter' && provider !== 'openai_compatible') {
      return NextResponse.json(
        { error: 'Provider inválido. Use "google", "openai", "opencode_go", "openrouter" ou "openai_compatible".' },
        { status: 400 }
      )
    }

    const keyName =
      provider === 'google' ? 'google_api_key'
      : provider === 'openai' ? 'openai_api_key'
      : provider === 'openrouter' ? 'openrouter_api_key'
      : provider === 'openai_compatible' ? 'openai_compatible_api_key'
      : 'opencode_go_api_key'
    // OpenAI compatível: remove a URL junto com a chave
    const keyNames = provider === 'openai_compatible' ? [keyName, 'openai_compatible_base_url'] : [keyName]

    const { error } = await supabase.admin
      ?.from('settings')
      .delete()
      .in('key', keyNames) || { error: new Error('Supabase not configured') }

    if (error) {
      console.error('Supabase error:', error)
      throw new Error('Failed to delete from database')
    }

    clearSettingsCache()
    clearAiCenterCache()

    return NextResponse.json({
      success: true,
      message: `${provider} API key removed successfully`,
      deleted: keyName,
    })
  } catch (error) {
    console.error('Error removing AI settings:', error)
    return NextResponse.json({ error: 'Failed to remove AI settings' }, { status: 500 })
  }
}
