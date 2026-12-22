# Painel de leads (`/atendimento/leads`)

Painel online de leads, mobile-first, usado pelo dono (sessão admin) e por atendentes
(link de atendente com a permissão `leadsOnly`). Cada contato registrado vira um evento
no histórico (somente inclusão); o que um grava aparece para os outros (atualiza a cada 10 s).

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
| `PATCH /api/leads/board/[phone]` | só sessão admin | `{nome?, prioridade?, pedido?, texto_pronto?, oculto?, versao?}` — `versao` diferente da atual → **409** |
| `POST /api/leads/import` | só sessão admin | JSON do gerador do painel HTML |

`proxy.ts` deixa `/api/leads/*` chegar às rotas sem cookie porque elas fazem a própria
autenticação (`lib/attendant-auth.ts`). Todas as respostas têm `Cache-Control: no-store`.

## Sincronização ("como planilha online")

- Tudo é gravado no servidor (`lead_board` e `lead_attendance_events`); nada fica só no aparelho.
  As respostas têm `no-store` e o service worker não intercepta `/api/*`.
- A tela busca de novo a cada **10 s** com a aba visível, na hora ao voltar para a aba/janela
  e quando a internet volta (React Query, sem Realtime/chave anon).
- **Eventos** (registrar contato) são só inclusão: dois registros ao mesmo tempo gravam os dois.
- **Edição** (admin): o formulário guarda `versao` (= `updated_at` da linha, `null` para lead do
  inbox ainda sem linha) e envia só os campos alterados. Se outra pessoa salvou antes, o
  servidor responde `409 {error, code:'conflict', current}` e **não grava**; a tela mostra os
  valores atuais e o próximo "Salvar" grava conscientemente sobre a versão nova. PATCH sem
  `versao` (cliente antigo) mantém o comportamento antigo (última gravação vence).
- Rascunhos (registrar/editar) ficam no `sessionStorage` da aba: sobrevivem à atualização
  automática, ao recarregar e ao filtro (card com formulário aberto continua na lista).
- Avisos: "Salvando… / Salvo às HH:MM", "Falha ao salvar: …" (fica até fechar ou salvar de novo)
  e "Sem internet / Falha ao atualizar — sem atualizar desde HH:MM".

## Texto pronto (botão "Abrir WhatsApp com texto" / "Copiar texto")

Padrão (código: `lib/leads/message.ts`, `DEFAULT_LEAD_TEXT`):

```
Olá {nome},
Sou a Pandora, especialista que dará continuidade em seu atendimento de forma humana, a Lia nossa atendente virtual que passou seu contato e iremos seguir agora por aqui para entender melhor seu perfil e como podemos lhe atender.
```

- `{nome}` = primeira palavra do nome do lead, capitalizada (`MARIA silva` → `Maria`). Nome
  inválido (vazio, `null`/`undefined`, só números/telefone, só símbolos/emoji, palavra com dígito,
  uma letra só, nome genérico como `Lead` ou `Lead Terranoá`) → a primeira linha vira exatamente
  `Olá,`.
- **Origem do texto (decisão do dono, vale para leads antigos e novos):** só é personalizado o
  texto **gravado à mão no painel pelo admin** (`lead_board.updated_by = 'admin'`). Linha cuja
  última gravação veio da importação (`updated_by = 'admin (importação)'`) ou legada
  (`updated_by` nulo) mostra **sempre** o padrão Pandora dinâmico, mesmo com texto salvo (ex.:
  `Oi, tudo bem? Eu sou o ______, corretor…`, `Hi! I'm ______, real estate broker…`,
  `Oi, tudo bem? Aqui é do time de corretores…` ou qualquer outro). Nada é reescrito no banco
  por isso. Código: `isCustomLeadText` / `rowLeadTextTemplate` / `resolveRowLeadText`.
- Mesmo numa linha manual, o texto salvo é trocado pelo padrão dinâmico **na leitura**, com o
  primeiro nome **atual** do lead, quando é:
  1. vazio; ou
  2. o padrão antigo do painel (`Olá[, Nome]! Aqui é ______, tudo bem? Vi sua conversa com a
     gente pelo WhatsApp e queria te ajudar pessoalmente. Posso te ligar?`, inclusive com
     `{nome}` cru); ou
  3. qualquer texto com a assinatura do gerador antigo `aqui é ______` (3+ `_`, sem diferenciar
     maiúsculas); ou
  4. o próprio padrão da Pandora, cru ou já preenchido: primeira linha `Olá {nome},`,
     `Olá <qualquer nome>,` ou `Olá,` e a segunda linha idêntica, tolerando espaços/tabs no fim
     das linhas (ex.: `Olá {nome}, `), CRLF e linhas em branco no início/fim. Assim, um texto
     gravado com o nome antigo do lead passa a mostrar o nome atual.
- Qualquer outro texto **gravado à mão** é **personalizado** e fica como está (o `{nome}` é preenchido; `______`
  continua sendo o nome de quem envia). Salvar pelo painel um texto vazio ou igual ao padrão
  grava `''` (volta a seguir o padrão).
- Editar pelo painel outro campo (nome, prioridade, pedido, oculto) de uma linha que **não** era
  manual, sem mexer no texto, grava `texto_pronto: ''` junto — o texto importado não vira
  personalizado só porque a linha passou a ser "editada à mão". O formulário "Editar" mostra o
  padrão no campo de texto quando o texto não é personalizado e só envia o texto se ele mudou.
  O mesmo vale ao criar a linha de um lead que veio do inbox.

### Indicador no GET

`GET /api/leads/board` devolve, além de `viewer`, `config`, `leads` e `generated_at`, o campo
aditivo top-level **`padraoPandora: true`**: o contrato acima está ativo (o importador não define
texto; o padrão é dinâmico no servidor). Nenhum campo existente mudou.

## Importador → `/api/leads/import` (contrato do campo `texto`)

**O importador não define texto.** O campo `texto` do arquivo é **ignorado** (qualquer valor:
vazio, ausente, com `{nome}`, padrão antigo ou texto livre) e o servidor aplica o padrão Pandora
dinâmico.

- Lead **novo** → grava `texto_pronto = ''` (padrão dinâmico).
- Lead **existente** cuja última gravação foi de importação (ou legada) → passa a `''`.
- Lead **existente editado à mão no painel** → mantém o texto manual (nunca é sobrescrito nem
  limpo pelo import; se o texto manual for um padrão, regras 1–4, fica `''`).
- Para um lead ter texto próprio, o admin grava o texto no painel ("Editar").
- Lead já existente: campo vazio no arquivo nunca apaga valor salvo; lead **editado à mão no
  painel** (`updated_by = 'admin'`) mantém nome/prioridade/pedido/texto (o importador só atualiza
  `ultima`); linhas sem mudança não são regravadas (não mudam a `versao`).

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

## Histórico completo por lead (migração `20261213000000_lead_history.sql`)

- **Próximo passo**: campo opcional no "Registrar contato" (até 500 caracteres), gravado em
  `lead_attendance_events.next_step` (coluna nullable). Eventos antigos/importados ficam sem.
- **Trilha de alterações**: tabela `lead_board_changes` (somente inclusão; trigger bloqueia
  UPDATE/DELETE/TRUNCATE; RLS ligada sem policies). Uma linha por campo que mudou
  (`nome`, `prioridade`, `pedido`, `texto_pronto`, `oculto`) com `valor_anterior`,
  `valor_novo`, autor e `changed_at`. Gravada:
  - no `PATCH /api/leads/board/[phone]` (autor = acesso: `admin`, ou nome do token se um dia
    atendente puder editar); conflito 409 não grava nada;
  - na importação, quando o valor realmente muda (autor `importado`). Lead criado pela
    importação não gera linhas (não há "antes"); `ultima` não entra na trilha.
    `texto_pronto` também não: o importador não define texto (só limpa o texto importado para
    `''`, sem mudar o que é exibido).
  - texto alterado à mão no `PATCH` entra normalmente. A limpeza implícita do texto importado
    (`texto_pronto: ''` quando a linha vira manual por outro campo) não gera linha de texto.
  - Não é transacional com `lead_board`: se a trilha falhar, a edição fica salva e o erro vai
    para o log do servidor.
- `lead_board.updated_by` continua igual (`admin` = edição manual, usado pela importação).
- **Autor** vem sempre do acesso (nome do token do atendente ou `admin`), nunca do corpo.
- **No card**: "Histórico (n)" junta contatos e alterações, mais recente primeiro, com autor,
  data/hora em America/Sao_Paulo, observação, próximo passo e "Campo: antes → depois".
  Vem do servidor (persiste ao reabrir). O admin recebe a trilha (`LeadItem.alteracoes`);
  para o atendente `alteracoes` vem `[]` (ele vê os contatos como antes).
- Sem a migração aplicada o GET continua funcionando (sem próximo passo/trilha); registrar
  contato **com** próximo passo falha até aplicar. Aplique a migração antes do deploy.

## Desligar

- Atendente: desativar/excluir o token em Configurações → Atendentes (efeito imediato: 401).
- Painel inteiro: remover `'/api/leads/'` de `PUBLIC_API_ROUTES` em `proxy.ts` (as rotas
  passam a exigir cookie no proxy) ou reverter o deploy. Os dados ficam nas tabelas
  `lead_board`, `lead_attendance_events` e `lead_board_changes`.
