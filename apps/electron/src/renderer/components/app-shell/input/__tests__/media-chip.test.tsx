import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import type { MediaRoleChoices } from '@craft-agent/shared/media/types'
import en from '../../../../../../../../packages/shared/src/i18n/locales/en.json'
import { mediaRolesReducer, nextRadioIndex } from '../media-chip-state'
import { MediaRoleGroup } from '../MediaModelChip'

const role = (over: Partial<MediaRoleChoices> = {}): MediaRoleChoices => ({
  role: 'image', label: 'Image generation',
  options: [
    { connection: 'c1', connectionName: 'One', model: 'm1', name: 'Model One' },
    { connection: 'c1', connectionName: 'One', model: 'm2' },
  ],
  ...over,
} as MediaRoleChoices)

describe('mediaRolesReducer', () => {
  const loaded = [role()]
  it('keeps the previous roles through a refresh (no event empties them) until loaded arrives', () => {
    let state = mediaRolesReducer([], { type: 'loaded', roles: loaded })
    // A refresh dispatches nothing; the reducer has no clearing event for it.
    expect(state).toBe(loaded)
    state = mediaRolesReducer(state, { type: 'loaded', roles: [role({ selected: { connection: 'c1', model: 'm2' } })] })
    expect(state[0]?.selected?.model).toBe('m2')
  })
  it('empties only on failure (older server) or a chat switch', () => {
    expect(mediaRolesReducer(loaded, { type: 'failed' })).toEqual([])
    expect(mediaRolesReducer(loaded, { type: 'reset' })).toEqual([])
  })
  it('applies a pick optimistically, and clears it for Automatic', () => {
    const picked = mediaRolesReducer(loaded, { type: 'picked', role: 'image', choice: { connection: 'c1', model: 'm1' } })
    expect(picked[0]?.selected).toEqual({ connection: 'c1', model: 'm1' })
    expect(mediaRolesReducer(picked, { type: 'picked', role: 'image', choice: null })[0]?.selected).toBeUndefined()
  })
})

describe('nextRadioIndex', () => {
  it('moves with arrows, wraps, and supports Home/End', () => {
    expect(nextRadioIndex('ArrowDown', 0, 3)).toBe(1)
    expect(nextRadioIndex('ArrowDown', 2, 3)).toBe(0)
    expect(nextRadioIndex('ArrowUp', 0, 3)).toBe(2)
    expect(nextRadioIndex('ArrowRight', 1, 3)).toBe(2)
    expect(nextRadioIndex('ArrowLeft', 1, 3)).toBe(0)
    expect(nextRadioIndex('Home', 2, 3)).toBe(0)
    expect(nextRadioIndex('End', 0, 3)).toBe(2)
  })
  it('ignores other keys', () => {
    expect(nextRadioIndex('a', 0, 3)).toBeNull()
    expect(nextRadioIndex('Tab', 0, 3)).toBeNull()
    expect(nextRadioIndex('ArrowDown', 0, 0)).toBeNull()
  })
})

describe('MediaRoleGroup', () => {
  async function render(r: MediaRoleChoices): Promise<string> {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', keySeparator: false, interpolation: { escapeValue: false }, resources: { en: { translation: en as Record<string, string> } } })
    return renderToStaticMarkup(<I18nextProvider i18n={i18n}><MediaRoleGroup role={r} multipleConnections={false} onPick={() => {}} /></I18nextProvider>)
  }

  it('exposes a radiogroup labelled by the translated role header, with radio options', async () => {
    const html = await render(role({ selected: { connection: 'c1', model: 'm2' } }))
    const header = html.match(/<div id="([^"]+)"[^>]*>Image generation<\/div>/)
    expect(header).not.toBeNull()
    expect(html).toContain(`role="radiogroup" aria-labelledby="${header![1]}"`)
    expect(html.match(/role="radio"/g)).toHaveLength(3)
    expect(html).toContain('>Automatic<')
  })

  it('marks exactly the selected option checked and makes it the only tab stop', async () => {
    const html = await render(role({ selected: { connection: 'c1', model: 'm2' } }))
    const buttons = html.match(/<button[^>]*role="radio"[^>]*>/g)!
    expect(buttons.map(b => /aria-checked="true"/.test(b))).toEqual([false, false, true])
    expect(buttons.map(b => /tabindex="0"/.test(b))).toEqual([false, false, true])
  })

  it('checks Automatic and makes it the tab stop when nothing is picked', async () => {
    const html = await render(role())
    const buttons = html.match(/<button[^>]*role="radio"[^>]*>/g)!
    expect(buttons.map(b => /aria-checked="true"/.test(b))).toEqual([true, false, false])
    expect(buttons.map(b => /tabindex="0"/.test(b))).toEqual([true, false, false])
  })
})
