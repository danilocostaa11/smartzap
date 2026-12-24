-- =============================================================================
-- PLANO DE VOLTA de 20261211000000_revoke_anon_table_read.sql
-- =============================================================================
-- Use SÓ se algo do app quebrar depois da migração e não der para corrigir o
-- código a tempo. Isto REABRE a falha: quem tiver a chave publicável volta a
-- ler conversas, mensagens e contatos pela REST. Reaplique a migração assim que
-- possível. Idempotente. Não restaura o acesso anônimo a contact_lists/
-- contact_list_members (nada no app dependia disso).
-- Também devolve o GRANT SELECT (com a policy de negação USING false, que
-- continua no lugar) nas 10 tabelas usadas em joins pelas Server Actions
-- antigas — necessário se o CÓDIGO também for revertido.
-- =============================================================================

GRANT SELECT ON TABLE
  public.campaigns, public.contacts, public.templates, public.flows,
  public.inbox_conversations, public.inbox_messages, public.account_alerts
TO anon;

DROP POLICY IF EXISTS "anon_select_campaigns" ON public.campaigns;
DROP POLICY IF EXISTS "anon_select_contacts" ON public.contacts;
DROP POLICY IF EXISTS "anon_select_templates" ON public.templates;
DROP POLICY IF EXISTS "anon_select_flows" ON public.flows;
DROP POLICY IF EXISTS "anon_select_inbox_conversations" ON public.inbox_conversations;
DROP POLICY IF EXISTS "anon_select_inbox_messages" ON public.inbox_messages;
DROP POLICY IF EXISTS "anon_select_account_alerts" ON public.account_alerts;

CREATE POLICY "anon_select_campaigns" ON public.campaigns FOR SELECT TO anon USING (true);
CREATE POLICY "anon_select_contacts" ON public.contacts FOR SELECT TO anon USING (true);
CREATE POLICY "anon_select_templates" ON public.templates FOR SELECT TO anon USING (true);
CREATE POLICY "anon_select_flows" ON public.flows FOR SELECT TO anon USING (true);
CREATE POLICY "anon_select_inbox_conversations" ON public.inbox_conversations FOR SELECT TO anon USING (true);
CREATE POLICY "anon_select_inbox_messages" ON public.inbox_messages FOR SELECT TO anon USING (true);
CREATE POLICY "anon_select_account_alerts" ON public.account_alerts FOR SELECT TO anon USING (true);

-- Estado anterior das tabelas de join: GRANT SELECT para anon + RLS USING (false)
-- (o anon não lê nenhuma linha delas; só evita erro de permissão nos joins).
GRANT SELECT ON TABLE
  public.campaign_contacts, public.inbox_conversation_labels, public.inbox_labels,
  public.ai_agents, public.campaign_folders, public.campaign_tag_assignments,
  public.campaign_tags, public.template_project_items, public.template_projects,
  public.flow_submissions
TO anon;
