// @vitest-environment node
/** Texto pronto do WhatsApp: padrão novo, primeiro nome, padrão antigo x personalizado (dados fictícios). */
import { describe, expect, it } from 'vitest'
import { normalizeSavedText } from './service'
import {
  DEFAULT_LEAD_TEXT,
  fillLeadFirstName,
  firstValidName,
  isLegacyDefaultText,
  isPandoraDefaultText,
  resolveLeadText,
} from './message'

const SECOND_LINE =
  'Sou a Pandora, especialista que dará continuidade em seu atendimento de forma humana, a Lia nossa atendente virtual que passou seu contato e iremos seguir agora por aqui para entender melhor seu perfil e como podemos lhe atender.'

describe('padrão novo', () => {
  it('texto exato: quebra de linha e SEM espaço depois da vírgula', () => {
    expect(DEFAULT_LEAD_TEXT).toBe(`Olá {nome},\n${SECOND_LINE}`)
  })

  it('nome válido → "Olá Maria," + resto igual', () => {
    expect(resolveLeadText('', 'maria aparecida souza')).toBe(`Olá Maria,\n${SECOND_LINE}`)
    expect(resolveLeadText(null, 'JOSÉ')).toBe(`Olá José,\n${SECOND_LINE}`)
    expect(resolveLeadText('', '  ana-clara  ')).toBe(`Olá Ana-Clara,\n${SECOND_LINE}`)
    expect(resolveLeadText('', 'Maria, da Silva')).toBe(`Olá Maria,\n${SECOND_LINE}`)
  })

  it.each([
    ['vazio', ''],
    ['só espaços', '   '],
    ['null', null],
    ['undefined', undefined],
    ['"null"', 'null'],
    ['"undefined"', 'undefined'],
    ['telefone', '+55 (61) 99999-0000'],
    ['só números', '12345'],
    ['só símbolos', '***'],
    ['emoji', '😀'],
    ['emoji + nome', '😀🔥'],
    ['letra + dígito', 'Ana2'],
    ['uma letra', 'J'],
    ['genérico "Lead"', 'Lead'],
    ['genérico "Lead Terranoá"', 'Lead Terranoá'],
    ['genérico em maiúsculas', '  LEAD   TERRANOÁ '],
    ['genérico "Lead" + fim do telefone', 'Lead 0000'],
  ])('nome inválido (%s) → primeira linha exatamente "Olá,"', (_label, name) => {
    const text = resolveLeadText('', name)
    expect(text).toBe(`Olá,\n${SECOND_LINE}`)
  })

  it('firstValidName', () => {
    expect(firstValidName('élida')).toBe('Élida')
    expect(firstValidName("d'ávila")).toBe("D'Ávila")
    expect(firstValidName(42)).toBe('')
    // "Lead" só é genérico como primeira palavra inteira
    expect(firstValidName('Leandro')).toBe('Leandro')
    expect(firstValidName('Leda Lead')).toBe('Leda')
  })
})

describe('padrão antigo x personalizado', () => {
  const OLD_PANEL =
    'Olá, Maria! Aqui é ______, tudo bem? Vi sua conversa com a gente pelo WhatsApp e queria te ajudar pessoalmente. Posso te ligar?'

  it('padrão antigo do painel (resolvido, sem nome ou cru) é substituído', () => {
    expect(isLegacyDefaultText(OLD_PANEL)).toBe(true)
    expect(isLegacyDefaultText(OLD_PANEL.replace('Olá, Maria!', 'Olá!'))).toBe(true)
    expect(isLegacyDefaultText(OLD_PANEL.replace('Olá, Maria!', 'Olá{nome}!'))).toBe(true)
    expect(resolveLeadText(OLD_PANEL, 'Maria Souza')).toBe(`Olá Maria,\n${SECOND_LINE}`)
  })

  it('texto do gerador com "aqui é ______" é substituído', () => {
    expect(isLegacyDefaultText('Olá Ana, aqui é ______!')).toBe(true)
    expect(isLegacyDefaultText('Oi Bruno! AQUI É ___ da imobiliária')).toBe(true)
    expect(resolveLeadText('Olá Ana, aqui é ______!', 'Ana')).toBe(`Olá Ana,\n${SECOND_LINE}`)
  })

  it('texto personalizado é preservado (inclusive com ______ sem "aqui é")', () => {
    for (const t of ['Oi ______, tudo bem?', 'Bom dia! Sou o corretor do Residencial Teste.', 'Aqui é a equipe de vendas.']) {
      expect(isLegacyDefaultText(t)).toBe(false)
      expect(resolveLeadText(t, 'Maria')).toBe(t)
    }
  })

  it('personalizado com {nome}: preenche ou remove sem deixar espaço sobrando', () => {
    expect(resolveLeadText('Oi {nome}! Tudo bem?', 'carla')).toBe('Oi Carla! Tudo bem?')
    expect(fillLeadFirstName('Oi {nome}! Tudo bem?', '')).toBe('Oi! Tudo bem?')
  })

  it('salvar pelo painel: vazio/igual ao padrão/padrão antigo → "" (segue o padrão); outro → personalizado', () => {
    expect(normalizeSavedText('  ')).toBe('')
    expect(normalizeSavedText(DEFAULT_LEAD_TEXT)).toBe('')
    expect(normalizeSavedText(DEFAULT_LEAD_TEXT.replace(/\n/g, '\r\n'))).toBe('')
    expect(normalizeSavedText(OLD_PANEL)).toBe('')
    expect(normalizeSavedText(' Meu texto {nome} ')).toBe('Meu texto {nome}')
  })
})

describe('padrão Pandora já preenchido é padrão (não personalizado)', () => {
  const variants: Array<[string, string]> = [
    ['cru', `Olá {nome},\n${SECOND_LINE}`],
    ['cru com espaço após a vírgula', `Olá {nome}, \n${SECOND_LINE}`],
    ['preenchido com nome', `Olá Maria,\n${SECOND_LINE}`],
    ['preenchido com nome composto e espaço', `Olá Maria Clara, \n${SECOND_LINE}`],
    ['"Olá,"', `Olá,\n${SECOND_LINE}`],
    ['espaços/tab no fim das linhas e CRLF', `Olá João,  \r\n${SECOND_LINE} \t\r\n`],
    ['quebra de linha extra no fim', `Olá,\n${SECOND_LINE}\n\n`],
  ]

  it.each(variants)('%s → reconhecido', (_label, text) => {
    expect(isPandoraDefaultText(text)).toBe(true)
    expect(isLegacyDefaultText(text)).toBe(true)
  })

  it('reaplica com o primeiro nome ATUAL (nome mudou → texto mostra o novo nome)', () => {
    const savedWithOldName = `Olá Maria,\n${SECOND_LINE}`
    expect(resolveLeadText(savedWithOldName, 'Joana Pereira')).toBe(`Olá Joana,\n${SECOND_LINE}`)
    expect(resolveLeadText(savedWithOldName, '')).toBe(`Olá,\n${SECOND_LINE}`)
  })

  it('variações de conteúdo continuam personalizadas', () => {
    for (const t of [
      `Olá Maria!\n${SECOND_LINE}`,
      `Oi Maria,\n${SECOND_LINE}`,
      `Olá Maria,\n${SECOND_LINE} Abraços!`,
      `Olá Maria,\n\n${SECOND_LINE}`,
      `Olá Maria, ${SECOND_LINE}`,
    ]) {
      expect(isPandoraDefaultText(t)).toBe(false)
      expect(resolveLeadText(t, 'Joana')).toBe(t)
    }
  })
})
