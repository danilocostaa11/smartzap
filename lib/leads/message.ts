/**
 * Texto pronto do botão "Abrir WhatsApp com texto" / "Copiar texto" do painel de leads.
 * Sem dependências de servidor (usado na montagem do board e nos testes).
 *
 * Regras (documentadas em docs/painel-leads.md):
 * - Texto salvo vazio, reconhecidamente do PADRÃO ANTIGO ou o PRÓPRIO padrão da Pandora já
 *   preenchido (com qualquer nome, "Olá," ou espaços no fim das linhas) → usa o padrão dinâmico
 *   (`DEFAULT_LEAD_TEXT`) com o primeiro nome ATUAL do lead. Nada é regravado no banco: a troca é
 *   feita na leitura.
 * - `{nome}` é trocado pelo primeiro nome válido do lead. Sem nome válido, o placeholder
 *   (e o espaço antes dele) some e a linha perde os espaços do fim: "Olá {nome}," → "Olá,".
 * - Qualquer outro texto é PERSONALIZADO e fica como está (só o `{nome}` é preenchido;
 *   o `______` continua sendo o nome de quem envia, preenchido no navegador).
 * - Decisão do dono (adendo 2): só conta como personalizado o texto GRAVADO À MÃO no painel
 *   (`updated_by === MANUAL_EDITOR`). Texto que veio da importação (ou linha legada sem origem)
 *   nunca é personalizado → padrão Pandora dinâmico. Use `rowLeadTextTemplate`/`resolveRowLeadText`.
 */

/** Quem grava pelo painel (edição manual) e pela importação (coluna `lead_board.updated_by`). */
export const MANUAL_EDITOR = 'admin'
export const IMPORT_EDITOR = 'admin (importação)'


/** Linha 2 do padrão da Pandora (texto exato confirmado pelo dono). */
const PANDORA_SECOND_LINE =
  'Sou a Pandora, especialista que dará continuidade em seu atendimento de forma humana, a Lia nossa atendente virtual que passou seu contato e iremos seguir agora por aqui para entender melhor seu perfil e como podemos lhe atender.'

/** Padrão novo (texto exato confirmado pelo dono; SEM espaço depois da vírgula). */
export const DEFAULT_LEAD_TEXT = `Olá {nome},\n${PANDORA_SECOND_LINE}`

/** Placeholder do nome do LEAD (o `______` é o nome de quem envia). */
export const LEAD_FIRST_NAME_PLACEHOLDER = '{nome}'

/**
 * Padrão antigo do painel (lib/leads/board.ts até o PR #17), guardado já resolvido
 * ("Olá, Maria! Aqui é ______, …") ou cru ("Olá{nome}! …").
 */
const OLD_PANEL_DEFAULT =
  /^Olá(?:\{nome\}|, [^!\n]{1,120})?! Aqui é _{3,}, tudo bem\? Vi sua conversa com a gente pelo WhatsApp e queria te ajudar pessoalmente\. Posso te ligar\?$/

/** Assinatura do padrão antigo do gerador/importador: "aqui é ______" (3+ "_"). */
const OLD_GENERATOR_SIGNATURE = /\baqui é\s+_{3,}/i

/** "lead": nome genérico de cadastro ("Lead", "Lead Terranoá"), não é o nome da pessoa. */
const INVALID_NAME_WORDS = new Set(['null', 'undefined', 'nan', 'none', 'sem nome', 'n/a', 'lead'])

/**
 * Primeiro nome válido: primeira palavra do nome, capitalizada ("MARIA silva" → "Maria").
 * Inválido → '' (vazio, null/"null"/"undefined", só números/telefone, só símbolos, emoji,
 * palavra com dígitos ou símbolos no meio, uma letra só, nome genérico começando por "Lead").
 */
export function firstValidName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const full = raw.normalize('NFC').trim()
  if (!full || INVALID_NAME_WORDS.has(full.toLowerCase())) return ''
  const first = full.split(/\s+/)[0]
  // Tira pontuação/emoji colados nas pontas ("Maria," / "(Maria)"); dígitos invalidam a palavra.
  const word = first.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
  if (!word || INVALID_NAME_WORDS.has(word.toLowerCase())) return ''
  if (!/^\p{L}+(?:['’-]\p{L}+)*$/u.test(word)) return ''
  if ([...word.replace(/['’-]/g, '')].length < 2) return ''
  return word
    .toLocaleLowerCase('pt-BR')
    .replace(/(^|['’-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toLocaleUpperCase('pt-BR'))
}

/** Primeira linha do padrão da Pandora: "Olá {nome},", "Olá Nome Qualquer," ou "Olá,". */
const PANDORA_FIRST_LINE = /^Olá(?: \{nome\}| [^,\n]{1,120})?,$/

/**
 * Texto é o padrão da Pandora (cru ou já preenchido por versão anterior / importador)?
 * Tolera espaços/tabs no fim das linhas, CRLF e linhas em branco no início/fim; o resto tem de
 * ser idêntico. Ex.: "Olá {nome}, \n…", "Olá Maria,\n…", "Olá,\n…".
 */
export function isPandoraDefaultText(saved: string | null | undefined): boolean {
  const lines = (saved ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
  while (lines.length && !lines[0].trim()) lines.shift()
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  return lines.length === 2 && PANDORA_FIRST_LINE.test(lines[0]) && lines[1] === PANDORA_SECOND_LINE
}

/**
 * Texto salvo que segue o padrão dinâmico (não é personalizado): vazio, padrão antigo do
 * painel/gerador ou o próprio padrão da Pandora (preenchido ou não).
 */
export function isLegacyDefaultText(saved: string | null | undefined): boolean {
  const text = (saved ?? '').trim()
  if (!text) return true
  if (OLD_PANEL_DEFAULT.test(text)) return true
  if (OLD_GENERATOR_SIGNATURE.test(text)) return true
  return isPandoraDefaultText(text)
}

/** Modelo a usar para o lead: o texto salvo (personalizado) ou o padrão novo. */
export function leadTextTemplate(saved: string | null | undefined): string {
  return isLegacyDefaultText(saved) ? DEFAULT_LEAD_TEXT : (saved as string)
}

/** Troca `{nome}` pelo primeiro nome; sem nome, remove o placeholder sem deixar "Olá ,". */
export function fillLeadFirstName(template: string, leadName: unknown): string {
  if (!template.includes(LEAD_FIRST_NAME_PLACEHOLDER)) return template
  const name = firstValidName(leadName)
  return template
    .split('\n')
    .map((line) => {
      if (!line.includes(LEAD_FIRST_NAME_PLACEHOLDER)) return line
      if (name) return line.split(LEAD_FIRST_NAME_PLACEHOLDER).join(name)
      return line.replace(/[ \t]*\{nome\}/g, '').trimEnd()
    })
    .join('\n')
}

/** Texto pronto final do lead (antes do `______` → nome de quem envia, feito no navegador). */
export function resolveLeadText(saved: string | null | undefined, leadName: unknown): string {
  return fillLeadFirstName(leadTextTemplate(saved), leadName)
}

/** Linha do lead_board (só o que importa para o texto). */
export interface LeadTextSource {
  texto_pronto: string | null | undefined
  updated_by?: string | null
}

/**
 * Texto da linha é personalizado? Só se foi gravado À MÃO no painel (`updated_by === MANUAL_EDITOR`)
 * e não for um padrão (vazio/antigo/Pandora). Importação, nulo ou legado → padrão.
 */
export function isCustomLeadText(row: LeadTextSource): boolean {
  return row.updated_by === MANUAL_EDITOR && !isLegacyDefaultText(row.texto_pronto)
}

/** Modelo do lead considerando a origem do texto (ver `isCustomLeadText`). */
export function rowLeadTextTemplate(row: LeadTextSource): string {
  return isCustomLeadText(row) ? (row.texto_pronto as string) : DEFAULT_LEAD_TEXT
}

/** Texto pronto final do lead considerando a origem do texto. */
export function resolveRowLeadText(row: LeadTextSource, leadName: unknown): string {
  return fillLeadFirstName(rowLeadTextTemplate(row), leadName)
}
