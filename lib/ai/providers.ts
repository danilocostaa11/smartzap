/**
 * AI Providers Configuration
 *
 * Providers suportados:
 * - Google Gemini (chave própria, modelos carregados dinamicamente)
 * - OpenAI (chave própria, modelos carregados dinamicamente)
 * - OpenCode Go (gateway OpenAI-compatible — catálogo estático abaixo)
 * - OpenRouter (gateway OpenAI-compatible — catálogo estático abaixo, ids `org/modelo`)
 * - OpenAI compatível (URL própria, ex.: CLI Proxy — modelos lidos em GET <base>/models)
 *
 * Para Google/OpenAI os modelos reais são carregados via
 * GET /api/ai/models?provider=google|openai após configurar a chave.
 */

export type AIProvider = 'google' | 'openai' | 'opencode_go' | 'openrouter' | 'openai_compatible';

export interface AIModel {
    id: string;
    name: string;
    description?: string;
}

export interface AIProviderConfig {
    id: AIProvider;
    name: string;
    icon: string;
    models: AIModel[];
}

// =============================================================================
// OpenCode Go (gateway OpenAI-compatible)
// =============================================================================

/**
 * Base URL OpenAI-compatible do OpenCode Go.
 * Pode ser sobrescrita via env `OPENCODE_GO_BASE_URL` (lida no servidor).
 */
export const OPENCODE_GO_BASE_URL_DEFAULT = 'https://opencode.ai/zen/go/v1';

/**
 * Modelo padrão recomendado do OpenCode Go.
 * Constante única e fácil de trocar.
 */
export const OPENCODE_GO_DEFAULT_MODEL = 'claude-haiku-5-5';

/** Resolve a base URL do OpenCode Go (env tem prioridade). Server-side. */
export function resolveOpenCodeGoBaseUrl(): string {
    return process.env.OPENCODE_GO_BASE_URL?.trim() || OPENCODE_GO_BASE_URL_DEFAULT;
}

// =============================================================================
// Protocolo por modelo (o catálogo OpenCode Go mistura protocolos)
// =============================================================================

export type OpenCodeGoProtocol = 'anthropic' | 'responses' | 'chat';

/**
 * Modelos que falam o protocolo Anthropic Messages (`<base>/messages`).
 * Criados com `createAnthropic({ apiKey, baseURL }).languageModel(id)`.
 */
const OPENCODE_GO_ANTHROPIC_MODELS = new Set<string>([
    'claude-haiku-5-5',
    'minimax-m3',
    'qwen3.8-max',
    'qwen3.8-flash',
    'qwen3.7-plus',
]);

/**
 * Modelos que falam o protocolo OpenAI Responses (`createOpenAI(...).responses(id)`).
 * Não listados no catálogo abaixo (não os expomos na UI), mas o roteamento é correto
 * caso um id livre seja salvo.
 */
const OPENCODE_GO_RESPONSES_MODELS = new Set<string>([
    'grok-4.7',
    'gpt-6-luna',
    'gpt-5.6-luna',
    'muse-spark-1.3-contributor',
    'muse-spark-1.2-contributor',
]);

/**
 * Aliases de compatibilidade: ids antigos salvos em agentes → id atual do catálogo.
 */
const OPENCODE_GO_MODEL_ALIASES: Record<string, string> = {
    'deepseek-v4-flash': 'deepseek-v4.1-flash',
};

/** Normaliza um id de modelo OpenCode Go (resolve aliases de compat). */
export function normalizeOpenCodeGoModel(modelId: string): string {
    return OPENCODE_GO_MODEL_ALIASES[modelId] || modelId;
}

/** Decide qual protocolo usar para um modelo OpenCode Go. */
export function resolveOpenCodeGoProtocol(modelId: string): OpenCodeGoProtocol {
    const id = normalizeOpenCodeGoModel(modelId);
    if (OPENCODE_GO_ANTHROPIC_MODELS.has(id)) return 'anthropic';
    if (OPENCODE_GO_RESPONSES_MODELS.has(id)) return 'responses';
    return 'chat';
}

export interface OpenCodeGoModelOpts {
    /**
     * Sessão estável por conversa (ex.: id da conversa do inbox).
     * Se omitida, uma sessão aleatória é gerada por instância de modelo — o gateway
     * exige o header `x-opencode-session` em TODA requisição (erro 400 MissingSessionID).
     */
    sessionId?: string;
}

/** Nome do header de sessão exigido pelo OpenCode Go. */
export const OPENCODE_GO_SESSION_HEADER = 'x-opencode-session';

/**
 * Resolve o valor de `x-opencode-session`: usa o id informado (estável por conversa,
 * preferido para cache) ou gera um fallback aleatório quando não há conversa.
 */
export function resolveOpenCodeGoSessionId(sessionId?: string | null): string {
    const stable = sessionId?.trim();
    if (stable) return stable;
    return `smartzap-${globalThis.crypto.randomUUID()}`;
}

/**
 * Cria o LanguageModel correto para um modelo OpenCode Go, respeitando o protocolo:
 * - anthropic → `createAnthropic({ apiKey, baseURL }).languageModel(id)` (POST <base>/messages)
 * - responses → `createOpenAI({ apiKey, baseURL }).responses(id)`
 * - chat      → `createOpenAI({ apiKey, baseURL }).chat(id)` (POST <base>/chat/completions)
 *
 * Envia sempre `User-Agent: smartzap/1.0` e `x-opencode-session` (obrigatório no gateway).
 */
export async function createOpenCodeGoModel(modelId: string, apiKey: string, opts?: OpenCodeGoModelOpts) {
    const id = normalizeOpenCodeGoModel(modelId);
    const protocol = resolveOpenCodeGoProtocol(id);
    const baseURL = resolveOpenCodeGoBaseUrl();

    const headers: Record<string, string> = {
        'User-Agent': 'smartzap/1.0',
        [OPENCODE_GO_SESSION_HEADER]: resolveOpenCodeGoSessionId(opts?.sessionId),
    };

    if (protocol === 'anthropic') {
        const { createAnthropic } = await import('@ai-sdk/anthropic');
        return createAnthropic({ apiKey, baseURL, headers }).languageModel(id);
    }

    const { createOpenAI } = await import('@ai-sdk/openai');
    const client = createOpenAI({ apiKey, baseURL, headers });
    return protocol === 'responses' ? client.responses(id) : client.chat(id);
}

// =============================================================================
// OpenRouter (gateway OpenAI-compatible)
// =============================================================================

/** Base URL OpenAI-compatible do OpenRouter. Sobrescrevível via env `OPENROUTER_BASE_URL`. */
export const OPENROUTER_BASE_URL_DEFAULT = 'https://openrouter.ai/api/v1';

/** Modelo padrão do OpenRouter (sobrescrevível via env `OPENROUTER_DEFAULT_MODEL`). */
export const OPENROUTER_DEFAULT_MODEL = 'google/gemini-2.5-flash';

/** Resolve a base URL do OpenRouter (env tem prioridade). Server-side. */
export function resolveOpenRouterBaseUrl(): string {
    return process.env.OPENROUTER_BASE_URL?.trim() || OPENROUTER_BASE_URL_DEFAULT;
}

/** Padrão do OpenRouter, sobrescrevível por env OPENROUTER_DEFAULT_MODEL. */
export function resolveOpenRouterDefaultModel(): string {
    return process.env.OPENROUTER_DEFAULT_MODEL?.trim() || OPENROUTER_DEFAULT_MODEL;
}

/**
 * Resolve o id de modelo a usar quando o provider é OpenRouter.
 * - ids `org/modelo` (formato OpenRouter) passam direto;
 * - ids "nus" de outros providers salvos antes da troca são prefixados quando há
 *   equivalente óbvio (`gemini-*` → `google/…`, `gpt-*`/`o*` → `openai/…`);
 * - qualquer outro id (ex.: `claude-haiku-5-5` do OpenCode Go) cai no padrão.
 */
export function resolveOpenRouterModelId(modelId?: string | null): string {
    const id = (modelId || '').trim();
    if (!id) return resolveOpenRouterDefaultModel();
    if (id.includes('/')) return id;
    if (/^gemini-/.test(id)) return `google/${id}`;
    if (/^(gpt-|o\d)/.test(id)) return `openai/${id}`;
    return resolveOpenRouterDefaultModel();
}

/**
 * Cria o LanguageModel do OpenRouter (POST <base>/chat/completions).
 * Headers `HTTP-Referer`/`X-Title` são opcionais no OpenRouter (só atribuição).
 */
export async function createOpenRouterModel(modelId: string, apiKey: string) {
    const { createOpenAI } = await import('@ai-sdk/openai');
    const id = resolveOpenRouterModelId(modelId);
    const client = createOpenAI({
        apiKey,
        baseURL: resolveOpenRouterBaseUrl(),
        headers: { 'X-Title': 'SmartZap' },
        fetch: withOpenRouterDefaultReasoning(id),
    });
    return client.chat(id);
}

/**
 * Modelos cujo raciocínio é OPCIONAL e DESLIGADO por padrão no OpenRouter, mas que
 * raciocinam por padrão na API direta (ex.: Gemini 2.5 Flash = "dynamic thinking").
 * Sem isso, a mesma Lia via OpenRouter responde em ~1 s sem pensar, pula a busca na
 * base de conhecimento e ignora dados do prompt.
 */
const OPENROUTER_DEFAULT_REASONING_MODELS = /^(google\/gemini-2\.5-|anthropic\/claude-haiku-4\.5)/;

/** Orçamento de tokens de raciocínio quando ligamos o padrão (somado ao max_tokens). */
export const OPENROUTER_DEFAULT_REASONING_BUDGET = 1536;

/**
 * Wrapper de fetch: em /chat/completions de modelos com raciocínio opcional desligado,
 * liga `reasoning.max_tokens` (paridade com a API direta) e soma o orçamento ao limite
 * de saída, para o raciocínio não consumir a resposta. Não mexe se `reasoning` já veio.
 */
export function withOpenRouterDefaultReasoning(
    modelId: string,
    baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
): typeof fetch {
    if (!OPENROUTER_DEFAULT_REASONING_MODELS.test(modelId)) return baseFetch;
    return async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!url.endsWith('/chat/completions') || typeof init?.body !== 'string') {
            return baseFetch(input, init);
        }
        try {
            const body = JSON.parse(init.body) as Record<string, unknown>;
            if (body.reasoning === undefined) {
                body.reasoning = { max_tokens: OPENROUTER_DEFAULT_REASONING_BUDGET };
                for (const key of ['max_tokens', 'max_completion_tokens'] as const) {
                    if (typeof body[key] === 'number') {
                        body[key] = (body[key] as number) + OPENROUTER_DEFAULT_REASONING_BUDGET;
                    }
                }
                return baseFetch(input, { ...init, body: JSON.stringify(body) });
            }
        } catch {
            // corpo não-JSON: envia como veio
        }
        return baseFetch(input, init);
    };
}

export const AI_PROVIDERS: AIProviderConfig[] = [
    {
        id: 'google',
        name: 'Google (Gemini)',
        icon: '💎',
        models: [
            { id: 'gemini-flash-latest', name: 'Gemini Flash (sempre atual)', description: 'Alias auto-atualizado — recomendado' },
            { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', description: 'Aceita nível de raciocínio' },
            { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', description: 'Rápido e eficiente' },
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', description: 'Melhor para tarefas complexas' },
        ],
    },
    {
        id: 'openai',
        name: 'OpenAI (GPT)',
        icon: '🤖',
        models: [
            { id: 'gpt-4o', name: 'GPT-4o', description: 'Modelo principal' },
            { id: 'gpt-4o-mini', name: 'GPT-4o Mini', description: 'Rápido e econômico' },
        ],
    },
    {
        id: 'opencode_go',
        name: 'OpenCode Go',
        icon: '⚡',
        models: [
            // Padrão recomendado no topo (default). Trocar via OPENCODE_GO_DEFAULT_MODEL.
            { id: OPENCODE_GO_DEFAULT_MODEL, name: 'Claude Haiku 5.5', description: 'Rápido e econômico — RECOMENDADO' },
            { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', description: 'Rápido e econômico (exige região Global)' },
            { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', description: 'Alta capacidade (exige região Global)' },
            { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', description: 'Zhipu GLM rápido' },
            { id: 'glm-5.3', name: 'GLM 5.3', description: 'Zhipu GLM recente' },
            { id: 'glm-5.2', name: 'GLM 5.2', description: 'Zhipu GLM' },
            { id: 'kimi-k3', name: 'Kimi K3', description: 'Modelo Kimi atual' },
            { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', description: 'Otimizado para código' },
            { id: 'minimax-m3', name: 'MiniMax M3', description: 'Equilíbrio custo/qualidade' },
            { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', description: 'Leve e rápido' },
            { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', description: 'Qwen rápido' },
            { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', description: 'Qwen equilibrado' },
            { id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', description: 'MiMo rápido' },
            { id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro', description: 'MiMo pro' },
            { id: 'hy3', name: 'HY3', description: 'Tencent Hunyuan' },
        ],
    },
    {
        id: 'openrouter',
        name: 'OpenRouter',
        icon: '🔀',
        models: [
            // Padrão no topo. Ids conferidos em GET https://openrouter.ai/api/v1/models (28/11/2026).
            { id: OPENROUTER_DEFAULT_MODEL, name: 'Gemini 2.5 Flash (via OpenRouter)', description: 'Rápido — o OpenRouter marca este modelo para sair em 01/12/2026' },
            { id: 'google/gemini-3.5-flash', name: 'Gemini 3.5 Flash (via OpenRouter)', description: 'Raciocínio sempre ligado' },
            { id: 'google/gemini-3.7-flash', name: 'Gemini 3.7 Flash (via OpenRouter)', description: 'Raciocínio sempre ligado' },
            { id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash (via OpenRouter)', description: 'Mais capaz, mais lento' },
            { id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5 (via OpenRouter)', description: 'Rápido e econômico' },
            { id: 'anthropic/claude-haiku-4.5', name: 'Claude Haiku 4.5 (via OpenRouter)', description: 'Rápido' },
            { id: 'openai/gpt-5.4-mini', name: 'GPT-5.4 Mini (via OpenRouter)', description: 'Rápido e econômico' },
            { id: 'openai/gpt-4.1-mini', name: 'GPT-4.1 Mini (via OpenRouter)', description: 'Rápido e econômico' },
            { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash (via OpenRouter)', description: 'Muito econômico' },
            { id: 'moonshotai/kimi-k3', name: 'Kimi K3 (via OpenRouter)', description: 'Modelo Kimi atual' },
        ],
    },
    {
        id: 'openai_compatible',
        name: 'OpenAI compatível (proxy)',
        icon: '🔌',
        // Sem catálogo fixo: os modelos vêm de GET <base>/models do servidor configurado.
        models: [],
    },
];

const OPENCODE_GO_MODEL_IDS = new Set(
    AI_PROVIDERS.find((p) => p.id === 'opencode_go')?.models.map((m) => m.id) ?? []
);

/**
 * Get provider config by ID
 */
export function getProvider(providerId: AIProvider): AIProviderConfig | undefined {
    return AI_PROVIDERS.find(p => p.id === providerId);
}

/**
 * Get model config by ID
 */
export function getModel(providerId: AIProvider, modelId: string): AIModel | undefined {
    const provider = getProvider(providerId);
    return provider?.models.find(m => m.id === modelId);
}

/**
 * Get default model for a provider
 */
export function getDefaultModel(providerId: AIProvider): AIModel | undefined {
    const provider = getProvider(providerId);
    return provider?.models[0];
}

/** Modelos do catálogo OpenCode Go (sugestões — ids livres também são aceitos). */
export function isOpenCodeGoModel(modelId: string): boolean {
    return OPENCODE_GO_MODEL_IDS.has(normalizeOpenCodeGoModel(modelId));
}

/**
 * Resolve o id de modelo a usar quando o provider é OpenCode Go.
 * Ids de outros provedores (ex.: DEFAULT_MODEL_ID `gemini-*`, `gpt-4o*`) salvos
 * antes da troca de provider caem no padrão do OpenCode Go em vez de irem para o
 * gateway com um id inválido — e nunca são roteados para Google/OpenAI.
 */
export function resolveOpenCodeGoModelId(modelId?: string | null): string {
    const id = (modelId || '').trim();
    if (!id) return resolveOpenCodeGoDefaultModel();
    const isOtherProvider = AI_PROVIDERS.some(
        (p) => p.id !== 'opencode_go' && p.models.some((m) => m.id === id)
    ) || /^gemini-|^gpt-4o/.test(id);
    if (isOtherProvider) return resolveOpenCodeGoDefaultModel();
    return normalizeOpenCodeGoModel(id);
}

/** Padrão do OpenCode Go, sobrescrevível por env OPENCODE_GO_DEFAULT_MODEL. */
export function resolveOpenCodeGoDefaultModel(): string {
    return process.env.OPENCODE_GO_DEFAULT_MODEL?.trim() || OPENCODE_GO_DEFAULT_MODEL;
}
