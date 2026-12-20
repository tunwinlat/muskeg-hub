import { describe, expect, it } from 'bun:test'
import { createInstance } from 'i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
import de from '@craft-agent/shared/i18n/locales/de.json'
import { failureText, teamIssueTexts, translateTeamMessage, type Translate } from '../team-messages'
import { profileProblems, teamProblems, unknownModelLabel } from '../editor-drafts'

async function translator(lng: 'en' | 'de'): Promise<Translate> {
  const i18n = createInstance()
  await i18n.init({ lng, keySeparator: false, interpolation: { escapeValue: false }, resources: { en: { translation: en }, de: { translation: de } } })
  return (key, options) => i18n.t(key, options) as string
}

describe('translateTeamMessage', () => {
  it('translates a known code with its parameters', async () => {
    const t = await translator('de')
    expect(translateTeamMessage(t, { code: 'teamNotFound', params: { slug: 'blue' } }, 'Team "blue" not found'))
      .toBe('Team „blue“ nicht gefunden')
  })

  it('translates worker configuration codes with parameters', async () => {
    const t = await translator('de')
    expect(translateTeamMessage(t, { code: 'workerCapClamped', params: { field: 'maxPerMember', value: 99, ceiling: 10 } }, 'fallback')).toContain('99 überschreitet')
    expect(translateTeamMessage(t, { code: 'workerCapInvalid', params: { field: 'maxPerMember', fallback: 3 } }, 'English fallback')).toContain('3')
    expect(failureText(t, { error: 'Changed on disk', errorCode: 'workerChanged', errorParams: { id: 'formatter' } }, 'fallback'))
      .toContain('„formatter“ wurde geändert')
  })

  it('falls back to the English text for an unknown code, a missing code and a missing info', async () => {
    const t = await translator('de')
    expect(translateTeamMessage(t, { code: 'someFutureCode' }, 'English text')).toBe('English text')
    expect(translateTeamMessage(t, { code: '' }, 'English text')).toBe('English text')
    expect(translateTeamMessage(t, null, 'English text')).toBe('English text')
    expect(translateTeamMessage(t, undefined, 'English text')).toBe('English text')
  })
})

describe('failureText', () => {
  it('never returns an empty string: an empty or missing error uses the fallback', async () => {
    const t = await translator('en')
    expect(failureText(t, { error: undefined }, 'Something went wrong')).toBe('Something went wrong')
    expect(failureText(t, { error: '   ' }, 'Something went wrong')).toBe('Something went wrong')
    expect(failureText(t, undefined, 'Something went wrong')).toBe('Something went wrong')
    expect(failureText(t, null, 'Something went wrong')).toBe('Something went wrong')
  })

  it('translates a coded error and keeps an uncoded one as is', async () => {
    const t = await translator('de')
    expect(failureText(t, { error: 'Profile name is required', errorCode: 'profileNameRequired' }, 'x')).toBe('Der Profilname ist erforderlich')
    expect(failureText(t, { error: 'Path escapes teams directory: ..' }, 'x')).toBe('Path escapes teams directory: ..')
  })
})

describe('teamIssueTexts', () => {
  it('translates the issues that carry a code and leaves the others in English', async () => {
    const t = await translator('de')
    const texts = teamIssueTexts(t, {
      issues: ['TEAM.md: missing "lead"', 'workers: something odd'],
      issueCodes: [{ code: 'missingField', params: { file: 'TEAM.md', field: 'lead' } }, null],
    })
    expect(texts).toEqual(['TEAM.md: „lead“ fehlt', 'workers: something odd'])
  })

  it('works with a server that sends no codes at all', async () => {
    const t = await translator('de')
    expect(teamIssueTexts(t, { issues: ['a', 'b'] })).toEqual(['a', 'b'])
    expect(teamIssueTexts(t, {})).toEqual([])
  })
})

describe('editor helpers', () => {
  it('names the empty required fields', () => {
    expect(profileProblems({ name: ' ', role: '' })).toEqual(['name', 'role'])
    expect(profileProblems({ name: 'A', role: ' ' })).toEqual(['role'])
    expect(profileProblems({ name: 'A', role: 'B' })).toEqual([])
    expect(teamProblems({ name: '  ' })).toEqual(['name'])
    expect(teamProblems({ name: 'x' })).toEqual([])
  })

  it('labels a saved model "(missing)" only when the connection lists models', () => {
    expect(unknownModelLabel('gpt-x', ['a', 'b'], 'missing')).toBe('gpt-x (missing)')
    expect(unknownModelLabel('gpt-x', [], 'missing')).toBe('gpt-x')
  })
})
