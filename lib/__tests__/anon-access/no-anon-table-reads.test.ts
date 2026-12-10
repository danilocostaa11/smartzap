// @vitest-environment node
/**
 * Guarda de regressão: nenhum código pode voltar a LER tabelas do app com a
 * chave publicável (role anon) — nem no navegador (getSupabaseBrowser) nem no
 * servidor (createClient de lib/supabase-server). Depois da migração
 * 20261211000000 essas leituras devolvem vazio/401 e a tela quebraria.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../../..')
const DIRS = ['app', 'components', 'hooks', 'lib', 'services', 'utils']

// Arquivos que ainda usam o client anon de servidor, mas NÃO para as tabelas que
// tinham policy aberta (só ai_agents/settings/ai_agent_logs/push_subscriptions,
// que já eram bloqueadas antes desta mudança) — fora do escopo deste PR.
const KNOWN_ANON_SERVER_FILES = new Set([
  'app/api/inbox/chat/route.ts',
  'app/api/inbox/suggest/route.ts',
  'app/api/push/subscribe/route.ts',
  'app/api/push/unsubscribe/route.ts',
  'lib/push-notifications.ts',
])

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) out.push(p)
  }
  return out
}

const files = DIRS.flatMap((d) => walk(path.join(ROOT, d))).map((abs) => ({
  rel: path.relative(ROOT, abs).split(path.sep).join('/'),
  src: fs.readFileSync(abs, 'utf8'),
}))

describe('nenhuma leitura de tabela com a chave publicável', () => {
  it('navegador: getSupabaseBrowser() não é usado para .from()/.rpc()/.storage', () => {
    const offenders = files
      .filter((f) => f.rel !== 'lib/supabase.ts' && /getSupabaseBrowser\s*\(/.test(f.src))
      .filter((f) => /\.\s*(from|rpc)\s*\(\s*['"`]|\.storage\b/.test(f.src))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('servidor: createClient de @/lib/supabase-server só nos arquivos conhecidos', () => {
    const users = files
      .filter((f) => /from\s+['"]@\/lib\/supabase-server['"]/.test(f.src))
      .map((f) => f.rel)
      .filter((rel) => !KNOWN_ANON_SERVER_FILES.has(rel))
    expect(users).toEqual([])
  })

  it('os arquivos conhecidos não LEEM as tabelas que tinham policy anônima', () => {
    const SENSITIVE = ['inbox_conversations', 'inbox_messages', 'contacts', 'campaigns', 'templates', 'flows', 'account_alerts']
    for (const rel of KNOWN_ANON_SERVER_FILES) {
      const src = files.find((f) => f.rel === rel)?.src ?? ''
      for (const t of SENSITIVE) {
        const re = new RegExp(`\\.from\\(\\s*['"]${t}['"]\\s*\\)\\s*\\.\\s*select\\(`)
        expect(re.test(src), `${rel} lê ${t} com a chave publicável`).toBe(false)
      }
    }
  })
})
