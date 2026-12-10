-- Migration: painel de leads (lead_board + lead_attendance_events)
-- Purpose: painel online de leads usado pelo dono (sessão admin) e por atendentes
-- (link de atendente com permissão `leadsOnly`). Cada contato registrado vira um
-- evento SÓ DE INCLUSÃO em lead_attendance_events (trigger bloqueia UPDATE/DELETE).
-- Idempotente (IF NOT EXISTS / OR REPLACE / DROP ... IF EXISTS); não altera tabelas existentes.
-- Acesso apenas via service role nas rotas /api/leads/* (RLS ligada, sem policies).
-- Configuração (rótulos das prioridades, título, nota) fica em settings.key = 'lead_board_config'.

-- -----------------------------------------------------------------------------
-- lead_board: uma linha por lead (chave = telefone só dígitos, com 55)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lead_board (
    phone text PRIMARY KEY,
    nome text NOT NULL DEFAULT '',
    prioridade text NOT NULL DEFAULT '2',
    pedido text NOT NULL DEFAULT '',
    texto_pronto text NOT NULL DEFAULT '',
    ultima text,
    oculto boolean NOT NULL DEFAULT false,
    conversation_id uuid,
    origem text NOT NULL DEFAULT 'importado',
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_by text,
    CONSTRAINT lead_board_phone_digits CHECK (phone ~ '^55[0-9]{10,11}$'),
    CONSTRAINT lead_board_origem_check CHECK (origem IN ('importado', 'inbox')),
    CONSTRAINT lead_board_prioridade_len CHECK (char_length(prioridade) BETWEEN 1 AND 20)
);

COMMENT ON TABLE public.lead_board IS 'Painel de leads: dados editáveis pelo admin (prioridade, pedido, texto pronto, oculto)';

CREATE INDEX IF NOT EXISTS idx_lead_board_updated_at ON public.lead_board (updated_at DESC);

-- -----------------------------------------------------------------------------
-- lead_attendance_events: histórico de atendimento (somente inclusão)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lead_attendance_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    lead_phone text NOT NULL,
    actor_name text NOT NULL,
    actor_type text NOT NULL,
    attendant_token_id uuid,
    status text NOT NULL,
    occurred_at timestamp with time zone NOT NULL DEFAULT now(),
    note text,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    import_hash text,
    CONSTRAINT lead_events_phone_digits CHECK (lead_phone ~ '^55[0-9]{10,11}$'),
    CONSTRAINT lead_events_actor_type_check CHECK (actor_type IN ('admin', 'atendente', 'importado')),
    CONSTRAINT lead_events_status_check CHECK (status IN (
        'Chamado, sem resposta',
        'Atendido',
        'Visita agendada',
        'Visitou',
        'Proposta',
        'Vendido',
        'Sem interesse',
        'Número errado'
    )),
    CONSTRAINT lead_events_note_len CHECK (note IS NULL OR char_length(note) <= 2000),
    CONSTRAINT lead_events_actor_name_len CHECK (char_length(actor_name) BETWEEN 1 AND 120)
);

COMMENT ON TABLE public.lead_attendance_events IS 'Histórico de atendimento dos leads. Somente INSERT (trigger bloqueia UPDATE/DELETE)';

-- Índice único simples (não parcial) para servir de alvo do ON CONFLICT (import_hash) DO NOTHING
-- da importação. NULLs não conflitam entre si (eventos registrados no painel têm import_hash NULL).
CREATE UNIQUE INDEX IF NOT EXISTS uq_lead_events_import_hash
    ON public.lead_attendance_events (import_hash);

CREATE INDEX IF NOT EXISTS idx_lead_events_phone_occurred
    ON public.lead_attendance_events (lead_phone, occurred_at DESC);

-- Trigger: histórico só de inclusão
CREATE OR REPLACE FUNCTION public.lead_attendance_events_block_changes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'lead_attendance_events é somente inclusão (% bloqueado)', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS trg_lead_events_block_update_delete ON public.lead_attendance_events;
CREATE TRIGGER trg_lead_events_block_update_delete
    BEFORE UPDATE OR DELETE ON public.lead_attendance_events
    FOR EACH ROW EXECUTE FUNCTION public.lead_attendance_events_block_changes();

DROP TRIGGER IF EXISTS trg_lead_events_block_truncate ON public.lead_attendance_events;
CREATE TRIGGER trg_lead_events_block_truncate
    BEFORE TRUNCATE ON public.lead_attendance_events
    FOR EACH STATEMENT EXECUTE FUNCTION public.lead_attendance_events_block_changes();

-- -----------------------------------------------------------------------------
-- RLS ligada, sem policies: anon/authenticated não leem nem gravam.
-- O service role (rotas /api/leads/*) ignora RLS.
-- -----------------------------------------------------------------------------
ALTER TABLE public.lead_board ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lead_attendance_events ENABLE ROW LEVEL SECURITY;

-- Defesa extra: anon/authenticated sem nenhum privilégio (TRUNCATE não passa por RLS).
REVOKE ALL ON TABLE public.lead_board FROM anon, authenticated;
REVOKE ALL ON TABLE public.lead_attendance_events FROM anon, authenticated;
