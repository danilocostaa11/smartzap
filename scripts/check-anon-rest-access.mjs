#!/usr/bin/env node
/**
 * Confere se a chave publicável (anon) consegue ler dados pela REST do Supabase.
 *
 * Uso (depois de aplicar a migração 20261211000000_revoke_anon_table_read.sql):
 *
 *   SUPABASE_URL="https://<projeto>.supabase.co" \
 *   SUPABASE_PUBLISHABLE_KEY="<chave publicável>" \
 *   node scripts/check-anon-rest-access.mjs
 *
 * Também aceita NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
 * (ex.: `node --env-file=.env.local scripts/check-anon-rest-access.mjs`).
 * Use só a chave PUBLICÁVEL — nunca a secret/service role.
 *
 * Para cada tabela sensível faz um GET `/rest/v1/<tabela>?select=*&limit=1`
 * apenas com o header `apikey`. Passa quando o PostgREST nega a permissão
 * (código 42501, HTTP 401/403), quando a tabela não existe, ou 200 com lista
 * vazia. Chave inválida/URL errada dão "error" (saída 2), nunca falso OK. Também lê o OpenAPI de `/rest/v1/` e testa qualquer outra
 * tabela que a role anon ainda enxergue. Nada do conteúdo é impresso: só o
 * nome da tabela, o status HTTP e se veio linha.
 *
 * Saída: 0 = nenhuma linha exposta; 1 = alguma tabela devolveu linhas;
 *        2 = erro de uso/rede (não foi possível concluir).
 */

export const SENSITIVE_TABLES = [
  'inbox_conversations',
  'inbox_messages',
  'contacts',
  'campaigns',
  'campaign_contacts',
  'templates',
  'flows',
  'flow_submissions',
  'account_alerts',
  'settings',
  'attendant_tokens',
  'lead_board',
  'lead_attendance_events',
  'lead_forms',
  'contact_lists',
  'contact_list_members',
  'ai_agents',
  'ai_agent_logs',
  'push_subscriptions',
  'phone_suppressions',
  'inbox_labels',
  'inbox_conversation_labels',
  'inbox_quick_replies',
  'whatsapp_status_events',
  'workflow_conversations',
]

/** Códigos do PostgREST/Postgres que significam "anon não tem acesso". */
const DENIED_CODES = new Set(['42501'])
/** Tabela inexistente/não exposta (ex.: instalação sem essa migração). */
const MISSING_CODES = new Set(['PGRST205', '42P01', 'PGRST106'])

/**
 * Classifica a resposta da REST para uma tabela.
 * Só conta como bloqueio quando o PostgREST diz explicitamente que a permissão
 * foi negada (42501) ou que a tabela não existe/não está exposta. 401 de chave
 * inválida, URL errada etc. viram "error" (inconclusivo), nunca "ok".
 * @param {number} status
 * @param {unknown} body JSON já decodificado (ou null)
 * @returns {'blocked' | 'missing' | 'empty' | 'exposed' | 'error'}
 */
export function classifyProbe(status, body) {
  if (status >= 200 && status < 300) {
    if (Array.isArray(body)) return body.length === 0 ? 'empty' : 'exposed'
    return 'error'
  }
  const code = body && typeof body === 'object' ? String(/** @type {any} */ (body).code ?? '') : ''
  if ((status === 401 || status === 403 || status === 400) && DENIED_CODES.has(code)) return 'blocked'
  if ((status === 404 || status === 400) && MISSING_CODES.has(code)) return 'missing'
  return 'error'
}

/**
 * Recusa chaves que não sejam a publicável/anon (evita rodar com service role).
 * @param {string} key
 * @returns {string | null} motivo da recusa, ou null se ok
 */
export function rejectNonAnonKey(key) {
  if (/^sb_secret_/.test(key)) return 'Esta é uma chave SECRET. Use a chave publicável (anon).'
  if (/^eyJ/.test(key)) {
    try {
      const payload = JSON.parse(Buffer.from(key.split('.')[1] ?? '', 'base64url').toString('utf8'))
      if (payload?.role !== 'anon') return `Chave JWT com role "${payload?.role ?? '?'}". Use a chave anon/publicável.`
    } catch {
      return 'Chave JWT ilegível. Use a chave publicável (anon).'
    }
  }
  return null
}

/**
 * Extrai do OpenAPI do PostgREST os nomes de tabelas/views visíveis.
 * @param {unknown} spec
 * @returns {string[]}
 */
export function tablesFromOpenApi(spec) {
  const paths = spec && typeof spec === 'object' ? /** @type {any} */ (spec).paths : null
  if (!paths || typeof paths !== 'object') return []
  return Object.keys(paths)
    .filter((p) => p !== '/' && !p.startsWith('/rpc/'))
    .map((p) => p.replace(/^\//, ''))
    .filter(Boolean)
}

/**
 * @param {{ url: string, key: string, fetchImpl?: typeof fetch, tables?: string[] }} opts
 */
export async function runProbe({ url, key, fetchImpl = fetch, tables = SENSITIVE_TABLES }) {
  const base = url.replace(/\/+$/, '')
  const headers = { apikey: key, Accept: 'application/json' }

  /** @type {string[]} */
  let discovered = []
  let openApiStatus = 0
  try {
    const res = await fetchImpl(`${base}/rest/v1/`, { headers: { ...headers, Accept: 'application/openapi+json' } })
    openApiStatus = res.status
    if (res.ok) discovered = tablesFromOpenApi(await res.json().catch(() => null))
  } catch {
    openApiStatus = -1
  }

  const all = Array.from(new Set([...tables, ...discovered]))
  /** @type {{ table: string, status: number, result: string }[]} */
  const results = []
  for (const table of all) {
    try {
      const res = await fetchImpl(`${base}/rest/v1/${encodeURIComponent(table)}?select=*&limit=1`, { headers })
      const body = await res.json().catch(() => null)
      results.push({ table, status: res.status, result: classifyProbe(res.status, body) })
    } catch {
      results.push({ table, status: -1, result: 'error' })
    }
  }
  return { openApiStatus, discovered, results }
}

async function main() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const key =
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) {
    console.error('Defina SUPABASE_URL e SUPABASE_PUBLISHABLE_KEY (chave publicável/anon).')
    process.exit(2)
  }
  const rejected = rejectNonAnonKey(key)
  if (rejected) {
    console.error(rejected)
    process.exit(2)
  }

  const { openApiStatus, discovered, results } = await runProbe({ url, key })
  console.log(`OpenAPI /rest/v1/: HTTP ${openApiStatus}; tabelas visíveis para anon: ${discovered.length}`)
  for (const r of results) {
    console.log(`${r.result.padEnd(8)} HTTP ${String(r.status).padStart(3)}  ${r.table}`)
  }
  const exposed = results.filter((r) => r.result === 'exposed')
  const errors = results.filter((r) => r.result === 'error')
  if (exposed.length > 0) {
    console.error(`FALHA: ${exposed.length} tabela(s) devolveram linhas para anon: ${exposed.map((r) => r.table).join(', ')}`)
    process.exit(1)
  }
  if (errors.length > 0) {
    console.error(`INCONCLUSIVO: ${errors.length} tabela(s) com erro inesperado: ${errors.map((r) => `${r.table}(${r.status})`).join(', ')}`)
    process.exit(2)
  }
  console.log(`OK: nenhuma das ${results.length} tabelas devolveu linhas para a chave publicável.`)
}

const isDirectRun = (() => {
  try {
    return import.meta.url === new URL(`file://${process.argv[1]}`).href
  } catch {
    return false
  }
})()

if (isDirectRun) {
  main().catch((err) => {
    console.error('Erro inesperado:', err instanceof Error ? err.message : String(err))
    process.exit(2)
  })
}
