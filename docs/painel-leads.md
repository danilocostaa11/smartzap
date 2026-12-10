# Painel de leads (`/atendimento/leads`)

Painel online de leads, mobile-first, usado pelo dono (sessão admin) e por atendentes
(link de atendente com a permissão `leadsOnly`). Cada contato registrado vira um evento
no histórico (somente inclusão); o que um grava aparece para os outros (atualiza a cada 30 s).

## Acesso

| Quem | Como entra | Pode |
|---|---|---|
| Admin | login normal do SmartZap (cookie `smartzap_session`), abre `/atendimento/leads` sem token | tudo: ver ocultos, registrar, editar (prioridade, pedido, texto, nome, ocultar), importar JSON |
| Atendente | link `/atendimento/leads?token=...` (Configurações → Atendentes → "Só painel de leads") | ver lista (sem ocultos) e histórico, registrar contato |

- O token vai no header `X-Attendant-Token` (nunca no corpo). Se o header estiver presente,
  a requisição é tratada como atendente, mesmo havendo cookie de admin no aparelho.
- Token com `leadsOnly: true` recebe **403** em todas as APIs de conversa
  (`/api/attendant/conversations`, `/api/inbox/conversations/**`) e a página `/atendimento`
  redireciona para `/atendimento/leads`.
- Token inativo/expirado/desconhecido → **401** genérico.
- O autor do evento vem do servidor: nome do token, ou `admin` para a sessão.

## Rotas

| Rota | Auth | Descrição |
|---|---|---|
| `GET /api/leads/board` | token (canView) ou sessão | config + leads + histórico |
| `POST /api/leads/events` | token (canView) ou sessão | `{lead_phone, status, occurred_at?, note?}` |
| `PATCH /api/leads/board/[phone]` | só sessão admin | `{nome?, prioridade?, pedido?, texto_pronto?, oculto?}` |
| `POST /api/leads/import` | só sessão admin | JSON do gerador do painel HTML |

`proxy.ts` deixa `/api/leads/*` chegar às rotas sem cookie porque elas fazem a própria
autenticação (`lib/attendant-auth.ts`). Todas as respostas têm `Cache-Control: no-store`.

## Lista

`lead_board` + conversas do inbox dos últimos 90 dias que ainda não estão no board
(origem `inbox`: prioridade `0` se houve handoff da IA, com pedido = resumo do handoff;
senão `prioridade_inbox` da configuração). O número do dono (`HANDOFF_ALERT_WHATSAPP_TO`,
quando `HANDOFF_ALERT_ENABLED=true`) nunca aparece.

## Configuração

`settings.key = 'lead_board_config'` (JSON). Padrão se ausente:

```json
{"prioridades":{"0":"Pediram corretor","1":"Quentes","2":"Mornos","3":"Frios"},
 "titulo":"Painel de leads","nota":"","prioridade_inbox":"2","nome_admin":"Danilo"}
```

A importação atualiza `prioridades`, `titulo` e `nota`.

## Importação

Formato do gerador: `{projeto,titulo,atualizado,prioridades,nota,leads:[{prioridade,lead,telefone,pedido,ultima,texto,atendimento?:{corretor,status,data,obs}}]}`.
Upsert por telefone normalizado (só dígitos, com 55, nono dígito). `atendimento` vira evento
`importado` (autor = `corretor`) com `import_hash` — reimportar não duplica. Status antigos
(`Atendido – quente`, `Proposta / negociação`) são mapeados para os atuais e o original vai
na observação. `oculto`, `origem` e o histórico existente são preservados.

## Desligar

- Atendente: desativar/excluir o token em Configurações → Atendentes (efeito imediato: 401).
- Painel inteiro: remover `'/api/leads/'` de `PUBLIC_API_ROUTES` em `proxy.ts` (as rotas
  passam a exigir cookie no proxy) ou reverter o deploy. Os dados ficam nas tabelas
  `lead_board` e `lead_attendance_events`.
