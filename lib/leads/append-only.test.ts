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
const HISTORY_MIGRATION = join(ROOT, 'supabase/migrations/20261213000000_lead_history.sql')
const APPEND_ONLY_TABLES = ['lead_attendance_events', 'lead_board_changes'] as const

/** Arquivos .ts/.tsx (não-teste) de app/ e lib/ que citam as tabelas (grep é bem mais rápido que varrer em JS). */
function filesMentioningEvents(): string[] {
  let out = ''
  try {
    out = execFileSync('grep', ['-rlE', '--include=*.ts', '--include=*.tsx', APPEND_ONLY_TABLES.join('|'), 'app', 'lib'], { cwd: ROOT, encoding: 'utf8' })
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

  it('nenhum código do app faz update/delete em lead_attendance_events nem em lead_board_changes', () => {
    const offenders: string[] = []
    const files = filesMentioningEvents()
    expect(files.some((f) => f.endsWith('lib/leads/repo.ts'))).toBe(true)
    for (const file of files) {
      const src = readFileSync(file, 'utf8')
      if (!APPEND_ONLY_TABLES.some((t) => src.includes(t))) continue
      // Cada uso das tabelas: olha a cadeia até o fim da expressão
      const re = /from\(\s*['"](?:lead_attendance_events|lead_board_changes)['"]\s*\)([\s\S]{0,400})/g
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

describe('migração do histórico (20261213000000_lead_history.sql)', () => {
  const sql = readFileSync(HISTORY_MIGRATION, 'utf8')
  const code = sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')

  it('próximo passo: coluna nullable idempotente com limite de 500', () => {
    expect(code).toMatch(/ALTER TABLE public\.lead_attendance_events ADD COLUMN IF NOT EXISTS next_step text;/)
    expect(code).not.toMatch(/next_step text NOT NULL/i)
    expect(code).toMatch(/IF NOT EXISTS \(\s*SELECT 1 FROM pg_constraint\s+WHERE conname = 'lead_events_next_step_len'/)
    expect(code).toMatch(/char_length\(next_step\) <= 500/)
  })

  it('lead_board_changes: tabela idempotente, trigger bloqueia UPDATE/DELETE/TRUNCATE, RLS sem policies', () => {
    expect(code).toMatch(/CREATE TABLE IF NOT EXISTS public\.lead_board_changes/)
    for (const col of ['lead_phone', 'campo', 'valor_anterior', 'valor_novo', 'actor_name', 'actor_type', 'attendant_token_id', 'changed_at']) {
      expect(code).toMatch(new RegExp(`\\n\\s+${col} `))
    }
    expect(code).toMatch(/BEFORE UPDATE OR DELETE ON public\.lead_board_changes\s+FOR EACH ROW EXECUTE FUNCTION public\.lead_board_changes_block_changes\(\)/)
    expect(code).toMatch(/BEFORE TRUNCATE ON public\.lead_board_changes/)
    expect(code).toMatch(/RAISE EXCEPTION 'lead_board_changes é somente inclusão/)
    expect(code).toMatch(/DROP TRIGGER IF EXISTS trg_lead_changes_block_update_delete ON public\.lead_board_changes;/)
    expect(code).toMatch(/CREATE OR REPLACE FUNCTION public\.lead_board_changes_block_changes/)
    expect(code).toMatch(/ALTER TABLE public\.lead_board_changes ENABLE ROW LEVEL SECURITY/)
    expect(code).toMatch(/REVOKE ALL ON TABLE public\.lead_board_changes FROM anon, authenticated/)
    expect(code).not.toMatch(/CREATE POLICY/i)
    expect(code).not.toMatch(/GRANT /i)
  })

  it('não mexe em lead_board.updated_by nem apaga dados; desfazer documentado em comentário', () => {
    expect(code).not.toMatch(/lead_board\b(?!_changes)[\s\S]{0,80}updated_by/)
    expect(code).not.toMatch(/\b(DROP TABLE|DROP COLUMN|DELETE FROM|UPDATE public)\b/i)
    expect(code).not.toMatch(/^\s*TRUNCATE\b/im)
    expect(sql).toMatch(/COMO DESFAZER/)
    expect(sql).toMatch(/--\s+DROP TABLE IF EXISTS public\.lead_board_changes;/)
    expect(sql).toMatch(/--\s+ALTER TABLE public\.lead_attendance_events DROP COLUMN IF EXISTS next_step;/)
  })

  it('CHECK de campo/actor_type da trilha batem com o código', async () => {
    const { LEAD_TRACKED_FIELDS } = await import('./constants')
    for (const f of LEAD_TRACKED_FIELDS) expect(code).toContain(`'${f}'`)
    expect(code).toMatch(/actor_type IN \('admin', 'atendente', 'importado'\)/)
  })
})
