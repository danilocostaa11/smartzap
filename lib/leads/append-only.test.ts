// @vitest-environment node
/**
 * Histórico de atendimento é SÓ DE INCLUSÃO:
 * - a migração cria trigger que bloqueia UPDATE/DELETE/TRUNCATE e liga RLS;
 * - nenhum código do app faz update/delete/upsert-com-update em lead_attendance_events.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const MIGRATION = join(ROOT, 'supabase/migrations/20261210000000_lead_board.sql')

/** Arquivos .ts/.tsx (não-teste) de app/ e lib/ que citam a tabela (grep é bem mais rápido que varrer em JS). */
function filesMentioningEvents(): string[] {
  let out = ''
  try {
    out = execFileSync('grep', ['-rlE', '--include=*.ts', '--include=*.tsx', 'lead_attendance_events', 'app', 'lib'], { cwd: ROOT, encoding: 'utf8' })
  } catch (e) {
    out = String((e as { stdout?: string }).stdout ?? '') // grep sai com 1 quando não acha
  }
  return out.split('\n').filter((f) => f && !/\.test\.tsx?$/.test(f)).map((f) => join(ROOT, f))
}

describe('lead_attendance_events — só inclusão', () => {
  const sql = readFileSync(MIGRATION, 'utf8')

  it('migração: trigger BEFORE UPDATE OR DELETE e TRUNCATE que lança exceção', () => {
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON public\.lead_attendance_events/)
    expect(sql).toMatch(/BEFORE TRUNCATE ON public\.lead_attendance_events/)
    expect(sql).toMatch(/RAISE EXCEPTION/)
  })

  it('migração: idempotente, RLS ligada sem policies, CHECK dos status', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.lead_board/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.lead_attendance_events/)
    expect(sql).toMatch(/ALTER TABLE public\.lead_board ENABLE ROW LEVEL SECURITY/)
    expect(sql).toMatch(/ALTER TABLE public\.lead_attendance_events ENABLE ROW LEVEL SECURITY/)
    expect(sql).not.toMatch(/CREATE POLICY/i)
    for (const s of ['Chamado, sem resposta', 'Atendido', 'Visita agendada', 'Visitou', 'Proposta', 'Vendido', 'Sem interesse', 'Número errado']) {
      expect(sql).toContain(`'${s}'`)
    }
    expect(sql).toMatch(/DROP TRIGGER IF EXISTS trg_lead_events_block_update_delete/)
  })

  it('nenhum código do app faz update/delete em lead_attendance_events', () => {
    const offenders: string[] = []
    const files = filesMentioningEvents()
    expect(files.some((f) => f.endsWith('lib/leads/repo.ts'))).toBe(true)
    for (const file of files) {
      const src = readFileSync(file, 'utf8')
      if (!src.includes('lead_attendance_events')) continue
      // Cada uso da tabela: olha a cadeia até o fim da expressão
      const re = /from\(\s*['"]lead_attendance_events['"]\s*\)([\s\S]{0,400})/g
      let m: RegExpExecArray | null
      while ((m = re.exec(src))) {
        const chain = m[1].split(/\n\s*\n|;\s*\n/)[0]
        if (/\.(update|delete)\s*\(/.test(chain)) offenders.push(`${file}: update/delete`)
        if (/\.upsert\s*\(/.test(chain) && !/ignoreDuplicates:\s*true/.test(chain)) offenders.push(`${file}: upsert sem ignoreDuplicates`)
      }
    }
    expect(offenders).toEqual([])
  }, 30_000)
})
