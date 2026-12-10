// @vitest-environment node
/**
 * Checagens estáticas do SQL: init.sql não recria as policies abertas e a
 * migração nova é idempotente e cobre o que precisa.
 * (A migração também foi executada 2x num Postgres descartável — ver RELATORIO.)
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const DIR = path.resolve(__dirname, '../../../supabase/migrations')
const read = (f: string) => fs.readFileSync(path.join(DIR, f), 'utf8')
const stripComments = (sql: string) => sql.replace(/--.*$/gm, '')
const init = stripComments(read('00000000000000_init.sql'))
const MIGRATION = '20261211000000_revoke_anon_table_read.sql'
const mig = stripComments(read(MIGRATION))
const OPEN_TABLES = ['campaigns', 'contacts', 'templates', 'flows', 'inbox_conversations', 'inbox_messages', 'account_alerts']

describe('init.sql (instalações novas)', () => {
  it('não cria nenhuma policy USING (true) para anon/authenticated', () => {
    expect(init).not.toMatch(/CREATE POLICY[^;]*TO\s+(anon|authenticated|public)[^;]*USING\s*\(\s*true\s*\)/i)
  })
  it('não dá GRANT de tabela para anon/authenticated', () => {
    expect(init).not.toMatch(/GRANT\s+[^;]*\s+ON\s+(TABLE\s+)?(public\.)?\w+\s+TO\s+[^;]*\b(anon|authenticated)\b/i)
  })
  it('revoga tudo nas 7 tabelas que tinham leitura aberta', () => {
    for (const t of OPEN_TABLES) expect(init).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${t} FROM anon, authenticated;`))
  })
})

describe(`migração ${MIGRATION}`, () => {
  it('é a última migração (roda depois de init e lead_board)', () => {
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
    expect(files[files.length - 1]).toBe(MIGRATION)
  })
  it('remove as 7 policies com IF EXISTS (idempotente)', () => {
    for (const t of OPEN_TABLES) {
      expect(mig).toContain(`DROP POLICY IF EXISTS "anon_select_${t}" ON public.${t};`)
    }
  })
  it('liga RLS e revoga privilégios de anon/authenticated/PUBLIC em todas as tabelas do public', () => {
    expect(mig).toMatch(/ENABLE ROW LEVEL SECURITY/)
    expect(mig).toMatch(/REVOKE ALL ON TABLE %I\.%I FROM anon, authenticated, PUBLIC/)
    expect(mig).toMatch(/GRANT ALL ON TABLE %I\.%I TO service_role/)
    expect(mig).toMatch(/ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated/)
  })
  it('não apaga dados nem tabelas', () => {
    expect(mig).not.toMatch(/\b(DELETE\s+FROM|TRUNCATE|DROP\s+TABLE|DROP\s+SCHEMA|UPDATE\s+public\.)/i)
  })
  it('não cria nenhuma policy/grant novo para anon', () => {
    expect(mig).not.toMatch(/CREATE POLICY/i)
    expect(mig).not.toMatch(/GRANT[^;]*TO\s+[^;]*\banon\b/i)
  })
})
