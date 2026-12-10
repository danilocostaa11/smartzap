// @vitest-environment node
/**
 * Toda rota nos prefixos que o proxy deixa passar sem cookie (/api/leads/) ou com
 * header de token (/api/attendant/, /api/inbox/conversations/) — e a gestão de tokens
 * (/api/attendants, exceto /validate) — PRECISA chamar uma guarda de lib/attendant-auth
 * em CADA handler exportado. Evita que uma rota nova nasça aberta.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../../..')
const DIRS = ['app/api/leads', 'app/api/attendant', 'app/api/inbox/conversations', 'app/api/attendants']
const GUARDS = /await (requireLeadsAccess|requireConversationAccess|requireInboxAdmin)\(/
const HANDLER = /export async function (GET|POST|PUT|PATCH|DELETE)\b[\s\S]*?(?=\nexport |\n?$(?![\s\S]))/g

function routes(dir: string, out: string[] = []): string[] {
  const abs = join(ROOT, dir)
  for (const name of readdirSync(abs)) {
    const p = join(abs, name)
    if (statSync(p).isDirectory()) routes(relative(ROOT, p), out)
    else if (name === 'route.ts') out.push(p)
  }
  return out
}

describe('guardas obrigatórias nas rotas alcançáveis por token', () => {
  const files = DIRS.flatMap((d) => routes(d)).filter((f) => !f.includes('/attendants/validate/'))

  it('encontra as rotas esperadas', () => {
    expect(files.length).toBeGreaterThanOrEqual(15)
  })

  it.each(files.map((f) => [relative(ROOT, f), f]))('%s', (_rel, file) => {
    const src = readFileSync(file, 'utf8')
    const handlers = [...src.matchAll(HANDLER)]
    expect(handlers.length).toBeGreaterThan(0)
    for (const h of handlers) {
      // A guarda deve vir antes de qualquer acesso a dados no handler
      const body = h[0]
      const guardAt = body.search(GUARDS)
      expect(guardAt, `${h[1]} sem guarda`).toBeGreaterThan(-1)
      const dataAt = body.search(/supabase|getLeadRepo\(|createClient\(|Service\(|sendMessage\(|listMessages\(|getConversation\(/)
      if (dataAt > -1) expect(guardAt, `${h[1]}: guarda depois do acesso a dados`).toBeLessThan(dataAt)
    }
  })
})
