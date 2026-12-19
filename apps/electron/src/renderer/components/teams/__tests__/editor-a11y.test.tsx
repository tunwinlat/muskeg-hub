import { describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'

// The button pulls in the PDF viewer through the shared UI package; its worker import needs a stub in tests
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
const { ChipPicker, Field, requiredHint } = await import('../form-controls')

async function render(element: ReactElement): Promise<string> {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, interpolation: { escapeValue: false }, resources: { en: { translation: en } } })
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)
}

const attr = (html: string, tag: string, name: string): string | undefined =>
  new RegExp(`<${tag}[^>]*?\\s${name}="([^"]*)"`).exec(html)?.[1]

describe('Field', () => {
  it('links the label to the control through htmlFor/id and marks required fields', async () => {
    const html = await render(
      <Field label="Name" required hint="Shown in the list">
        {({ id, describedBy }) => <input id={id} aria-describedby={describedBy} aria-required="true" />}
      </Field>,
    )
    const controlId = attr(html, 'input', 'id')
    expect(controlId).toBeTruthy()
    expect(attr(html, 'label', 'for')).toBe(controlId)
    expect(html).toContain('<span aria-hidden="true" class="text-destructive">*</span>')
    // The hint is the control's description
    const hintId = attr(html, 'input', 'aria-describedby')
    expect(hintId).toBeTruthy()
    expect(html).toContain(`id="${hintId}"`)
  })

  it('gives two fields different ids', async () => {
    const html = await render(
      <>
        <Field label="A">{({ id }) => <input id={id} />}</Field>
        <Field label="B">{({ id }) => <input id={id} />}</Field>
      </>,
    )
    const ids = [...html.matchAll(/<input id="([^"]+)"/g)].map(m => m[1])
    expect(new Set(ids).size).toBe(2)
  })
})

describe('ChipPicker', () => {
  it('is a group named by its field label', async () => {
    const html = await render(
      <Field label="Sources" hint="Enabled when it works" group>
        {({ labelId, describedBy }) => (
          <ChipPicker labelledBy={labelId} describedBy={describedBy} options={[{ value: 'a', label: 'A' }]} selected={['a']} onChange={() => {}} emptyText="none" />
        )}
      </Field>,
    )
    const labelId = attr(html, 'label', 'id')
    expect(labelId).toBeTruthy()
    expect(html).toContain('role="group"')
    expect(attr(html, 'div', 'aria-labelledby')).toBe(labelId)
    // A group has no labelable element: the label must not point (htmlFor) at an id that doesn't exist
    expect(attr(html, 'label', 'for')).toBeUndefined()
    // ...and the hint describes the group
    const hintId = attr(html, 'div', 'aria-describedby')
    expect(hintId).toBeTruthy()
    expect(html).toContain(`id="${hintId}"`)
    expect(html).toContain('aria-pressed="true"')
  })
})

describe('requiredHint (why Save is disabled)', () => {
  const t = ((key: string, fallback: string) => fallback) as Parameters<typeof requiredHint>[0]
  it('names the missing field', () => {
    expect(requiredHint(t, ['name'])).toBe('Enter a name to continue.')
    expect(requiredHint(t, ['role'])).toBe('Enter a role to continue.')
    expect(requiredHint(t, ['name', 'role'])).toBe('Enter a name and a role to continue.')
  })
})
