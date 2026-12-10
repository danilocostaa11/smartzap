-- =============================================================================
-- Segurança: fecha a leitura anônima (chave publicável) das tabelas do app
-- =============================================================================
-- Problema: o init criava policies `anon_select_*` com USING (true) em
-- inbox_conversations, inbox_messages, contacts, campaigns, templates, flows e
-- account_alerts. A chave publicável vai no JS do site, então qualquer pessoa
-- conseguia ler conversas, mensagens e contatos pela REST do Supabase.
-- Além disso, contact_lists/contact_list_members foram criadas sem RLS.
--
-- Por que existiam: o realtime `postgres_changes` do navegador respeita RLS e o
-- navegador conecta como anon. O app passou a atualizar essas telas por polling
-- nas APIs autenticadas (lib/live-refresh.ts) e o servidor passou a usar o
-- service role (lib/supabase-server-admin.ts), então nada depende mais disso.
--
-- ORDEM: aplicar DEPOIS do deploy do código que acompanha esta migração.
--
-- Idempotente: pode rodar mais de uma vez. Não altera dados.
-- service_role (BYPASSRLS) e o dono das tabelas não são afetados.
-- Plano de volta: supabase/rollbacks/20261211000000_revoke_anon_table_read.sql
-- (recria as 7 policies e o GRANT SELECT para anon — reabre a falha).
-- =============================================================================

-- 1) Remove as policies de leitura aberta para anon
DROP POLICY IF EXISTS "anon_select_campaigns" ON public.campaigns;
DROP POLICY IF EXISTS "anon_select_contacts" ON public.contacts;
DROP POLICY IF EXISTS "anon_select_templates" ON public.templates;
DROP POLICY IF EXISTS "anon_select_flows" ON public.flows;
DROP POLICY IF EXISTS "anon_select_inbox_conversations" ON public.inbox_conversations;
DROP POLICY IF EXISTS "anon_select_inbox_messages" ON public.inbox_messages;
DROP POLICY IF EXISTS "anon_select_account_alerts" ON public.account_alerts;

-- 2) Remove QUALQUER outra policy permissiva (não "USING (false)") que valha
--    para anon, authenticated ou PUBLIC no schema public. O app não usa
--    Supabase Auth, então nenhuma delas é necessária; as de negação ficam.
DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND permissive = 'PERMISSIVE'
      AND (roles && ARRAY['anon', 'authenticated', 'public']::name[])
      AND coalesce(lower(regexp_replace(qual, '[\s()]', '', 'g')), '') <> 'false'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END
$$;

-- 3) RLS ligado em todas as tabelas do schema public (inclui contact_lists e
--    contact_list_members, que foram criadas sem RLS).
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT n.nspname, c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relrowsecurity
      -- tabelas de extensões não são do app
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', t.nspname, t.relname);
    EXCEPTION WHEN insufficient_privilege THEN
      -- Tabela de outro dono: não aborta a migração; o REVOKE abaixo já
      -- remove o acesso de anon/authenticated. Revisar manualmente.
      RAISE WARNING 'RLS não habilitado em %.% (sem permissão de dono)', t.nspname, t.relname;
    END;
  END LOOP;
END
$$;

-- 4) Nenhum privilégio de tabela/view para anon, authenticated ou PUBLIC.
--    service_role continua com acesso total (garantido explicitamente).
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT n.nspname, c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
  LOOP
    BEGIN
      EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM anon, authenticated, PUBLIC', t.nspname, t.relname);
      EXECUTE format('GRANT ALL ON TABLE %I.%I TO service_role', t.nspname, t.relname);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'Privilégios não ajustados em %.% (sem permissão de dono)', t.nspname, t.relname;
    END;
  END LOOP;
END
$$;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- 5) Objetos criados no futuro também nascem sem privilégio para anon/authenticated
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
-- Funções novas: sem EXECUTE para anon/authenticated (as existentes já têm
-- REVOKE explícito no init e nas migrações de 2026-02).
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;

-- Verificação (rodar à parte, só leitura):
--   SELECT tablename, policyname, roles, qual FROM pg_policies
--    WHERE schemaname = 'public' AND roles && ARRAY['anon','authenticated','public']::name[];
--   SELECT table_name, privilege_type FROM information_schema.role_table_grants
--    WHERE table_schema = 'public' AND grantee IN ('anon','authenticated','PUBLIC');
--   SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--    WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relrowsecurity;
--   Esperado: só policies deny_anon_select (USING false); 0 grants; 0 tabelas sem RLS.
