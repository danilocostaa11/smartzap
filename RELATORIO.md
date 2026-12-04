# Relatório — alerta de handoff por template

- **Branch:** `feat/handoff-alerta-template`
- **PR:** https://github.com/danilocostaa11/smartzap/pull/13
- **Base:** `sync-upstream-20261024`

## Arquivos alterados

- `app/api/webhook/route.ts` — conecta falha assíncrona 131047 ao fallback de handoff antes do fluxo existente de campanhas.
- `lib/handoff/handoff-alert-config.ts` — configura template e margem da janela.
- `lib/handoff/handoff-alert.ts` — consulta janela, decide canal, saneia parâmetros, envia template e registra/consome wamid no Redis.
- `lib/handoff/handoff-alert.test.ts` — cobre decisão, fallback síncrono/assíncrono, idempotência e saneamento.
- `lib/whatsapp-send.ts` — suporta idioma configurável e botão URL para template.

## Variáveis de ambiente novas

- `HANDOFF_ALERT_TEMPLATE_ENABLED` — `true` habilita template; padrão desligado.
- `HANDOFF_ALERT_TEMPLATE_NAME` — nome; padrão `axion_aviso_handoff_v1`.
- `HANDOFF_ALERT_TEMPLATE_LANG` — idioma; padrão `pt_BR`.
- `HANDOFF_ALERT_WINDOW_HOURS` — limite conservador em horas; padrão `23` (aceita valores maiores que zero até 24).

## Verificações

- `npx vitest run lib/handoff lib/inbox app/api/webhook app/api/ai` — **9 arquivos passaram; 113 testes passaram**.
- `npm test` — **137 arquivos passaram, 1 ignorado; 3.729 testes passaram, 2 ignorados**.
- `npx tsc --noEmit` — passou.
- `npx eslint app/api/webhook/route.ts lib/handoff/handoff-alert.ts lib/handoff/handoff-alert-config.ts lib/handoff/handoff-alert.test.ts lib/whatsapp-send.ts` — passou, sem erros ou avisos.
- `git diff --check` — passou.

## Privacidade, riscos e desligamento

O fallback assíncrono guarda no Redis por 24 horas apenas o destinatário, os componentes saneados do template e as configurações necessárias ao envio. A chave usa o wamid e é removida/marcada antes de enviar para garantir idempotência. Não há telefones, wamids ou conteúdo pessoal nos logs criados pela mudança. O webhook do OpenBot e a trava do número do dono permanecem inalterados.

Se a consulta do inbox falhar ou exceder o limite de tempo, a janela é tratada como incerta; com template habilitado, isso pode gerar uma entrega cobrada. O mecanismo assíncrono depende de Redis disponível e do status `failed` com código 131047 da Meta. O template precisa estar aprovado e compatível com os componentes configurados.

Para desligar o comportamento novo, defina `HANDOFF_ALERT_TEMPLATE_ENABLED=false` ou remova essa variável. O envio por texto livre continua como comportamento padrão. Para desligar todos os alertas, use também `HANDOFF_ALERT_ENABLED=false`.
