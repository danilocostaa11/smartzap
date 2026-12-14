-- Migration: histórico completo por lead (próximo passo + trilha de alterações)
-- Depende de: 20261210000000_lead_board.sql
--
-- 1) lead_attendance_events.next_step — "próximo passo" opcional do registro de contato
--    (coluna nova, nullable, até 500 caracteres). ADD COLUMN não dispara o trigger de
--    UPDATE/DELETE da tabela; eventos antigos ficam com NULL.
-- 2) lead_board_changes — trilha de alterações dos campos do lead (SÓ DE INCLUSÃO):
--    quem mudou (nome do token de atendente, 'admin' ou 'importado'), qual campo,
--    valor anterior e valor novo. Gravada pelo app no PATCH (edição no painel) e na
--    importação quando o valor muda. NÃO altera lead_board.updated_by (a importação
--    depende de updated_by = 'admin' para não sobrescrever edição manual).
--
-- Idempotente (IF NOT EXISTS / OR REPLACE / DROP ... IF EXISTS). Acesso só via service
-- role (RLS ligada, sem policies; anon/authenticated sem privilégios), igual às demais.
--
-- -----------------------------------------------------------------------------
-- COMO DESFAZER (rodar manualmente, nesta ordem; apaga a trilha gravada e os próximos passos):
--
--   DROP TABLE IF EXISTS public.lead_board_changes;            -- leva junto triggers e índices
--   DROP FUNCTION IF EXISTS public.lead_board_changes_block_changes();
--   ALTER TABLE public.lead_attendance_events DROP CONSTRAINT IF EXISTS lead_events_next_step_len;
--   ALTER TABLE public.lead_attendance_events DROP COLUMN IF EXISTS next_step;
--
-- Observação: DROP COLUMN é DDL e não passa pelo trigger de linha (só bloqueia UPDATE/DELETE/
-- TRUNCATE). O código do app tolera a ausência da coluna/tabela na leitura (GET do painel
-- continua funcionando sem próximo passo e sem trilha).
-- -----------------------------------------------------------------------------

-- -----------------------------------------------------------------------------
-- 1) Próximo passo no registro de contato
-- -----------------------------------------------------------------------------
ALTER TABLE public.lead_attendance_events ADD COLUMN IF NOT EXISTS next_step text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'lead_events_next_step_len'
          AND conrelid = 'public.lead_attendance_events'::regclass
    ) THEN
        ALTER TABLE public.lead_attendance_events
            ADD CONSTRAINT lead_events_next_step_len CHECK (next_step IS NULL OR char_length(next_step) <= 500);
    END IF;
END;
$$;

COMMENT ON COLUMN public.lead_attendance_events.next_step IS 'Próximo passo combinado no contato (opcional, até 500 caracteres)';

-- -----------------------------------------------------------------------------
-- 2) Trilha de alterações do lead (somente inclusão)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lead_board_changes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    lead_phone text NOT NULL,
    campo text NOT NULL,
    valor_anterior text,
    valor_novo text,
    actor_name text NOT NULL,
    actor_type text NOT NULL,
    attendant_token_id uuid,
    changed_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT lead_changes_phone_digits CHECK (lead_phone ~ '^55[0-9]{10,11}$'),
    CONSTRAINT lead_changes_campo_check CHECK (campo IN ('nome', 'prioridade', 'pedido', 'texto_pronto', 'oculto')),
    CONSTRAINT lead_changes_actor_type_check CHECK (actor_type IN ('admin', 'atendente', 'importado')),
    CONSTRAINT lead_changes_actor_name_len CHECK (char_length(actor_name) BETWEEN 1 AND 120),
    CONSTRAINT lead_changes_valor_anterior_len CHECK (valor_anterior IS NULL OR char_length(valor_anterior) <= 4000),
    CONSTRAINT lead_changes_valor_novo_len CHECK (valor_novo IS NULL OR char_length(valor_novo) <= 4000)
);

COMMENT ON TABLE public.lead_board_changes IS 'Trilha de alterações dos campos do lead (quem, quando, antes → depois). Somente INSERT (trigger bloqueia UPDATE/DELETE/TRUNCATE)';

CREATE INDEX IF NOT EXISTS idx_lead_changes_phone_changed
    ON public.lead_board_changes (lead_phone, changed_at DESC);

CREATE INDEX IF NOT EXISTS idx_lead_changes_changed_at
    ON public.lead_board_changes (changed_at DESC);

CREATE OR REPLACE FUNCTION public.lead_board_changes_block_changes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'lead_board_changes é somente inclusão (% bloqueado)', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS trg_lead_changes_block_update_delete ON public.lead_board_changes;
CREATE TRIGGER trg_lead_changes_block_update_delete
    BEFORE UPDATE OR DELETE ON public.lead_board_changes
    FOR EACH ROW EXECUTE FUNCTION public.lead_board_changes_block_changes();

DROP TRIGGER IF EXISTS trg_lead_changes_block_truncate ON public.lead_board_changes;
CREATE TRIGGER trg_lead_changes_block_truncate
    BEFORE TRUNCATE ON public.lead_board_changes
    FOR EACH STATEMENT EXECUTE FUNCTION public.lead_board_changes_block_changes();

-- RLS ligada, sem policies: só o service role (rotas /api/leads/*) lê e grava.
ALTER TABLE public.lead_board_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lead_board_changes FROM anon, authenticated;
