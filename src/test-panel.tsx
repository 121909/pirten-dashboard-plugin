import { createRequire } from 'node:module'
import { Box, plugin, storage } from 'orca'
import { assert, mount, type MockHost } from 'orca/testing'
import { mountPanel } from './panel'

const { parseHTML } = createRequire(import.meta.url)('linkedom') as { parseHTML(html: string): { document: Document } }
type Query = { type?: string; label?: string; text?: string | RegExp }
const selectors = new Map([
  ['Heading', 'h1'], ['Badge', '.badge'], ['Text', 'p'], ['Callout', '#message'],
  ['Switch', 'label'], ['Collapsible', 'summary'], ['Button', 'button']
])

export async function mountFrame(host: MockHost) {
  const { document } = parseHTML('<html><body></body></html>')
  const view = await mount({ default: () => <Box />, setup: () => mountPanel(document, { plugin, storage }) }, { host })
  function findAll({ type, label, text }: Query) {
    const selector = selectors.get(type ?? '') ?? '*'
    return Array.from(document.body.querySelectorAll<HTMLElement>(selector)).filter(item => {
      if (item.closest('[hidden]') || item.matches('style, details:not([open]) > :not(summary), details:not([open]) > :not(summary) *')) return false
      const content = item.textContent?.trim() ?? ''
      if (label) return content === label || content.startsWith(`${label} ·`)
      return text instanceof RegExp ? text.test(content) : text === undefined || text === content
    })
  }
  function control(label: string) {
    const element = findAll({ label, type: 'Switch' })[0]?.querySelector('input')
    assert.ok(element, label)
    return element
  }
  const settled = async () => {
    await new Promise(resolve => setImmediate(resolve))
    await view.settled()
  }
  await settled()
  return {
    document, settled, findAll, tree: () => document.body.innerHTML,
    get errors() { return view.errors }, get warnings() { return view.warnings }, get refusals() { return view.refusals },
    find: (query: Query) => findAll(query)[0] ?? null,
    unmount: () => view.unmount(),
    setVisible: (visible: boolean) => Object.defineProperty(document, 'hidden', { value: !visible, configurable: true }),
    valueOf: ({ label }: { label: string }) => control(label).checked,
    async press({ text }: { text: string }) {
      const button = findAll({ text, type: 'Button' })[0]
      assert.ok(button && !button.hasAttribute('disabled'), text)
      button.click()
      await settled()
    },
    async toggle({ label, type }: { label: string; type: string }) {
      if (type === 'Switch') {
        const input = control(label)
        input.checked = !input.checked
        input.dispatchEvent(new document.defaultView!.Event('change'))
      } else {
        const summary = findAll({ label, type })[0]
        assert.ok(summary, label)
        summary.parentElement!.toggleAttribute('open')
      }
      await settled()
    },
    async type({ label }: { label: string }, value: string) {
      const input = control(label)
      Object.defineProperty(input, 'value', { value, configurable: true, writable: true })
      input.dispatchEvent(new document.defaultView!.Event('input'))
      await settled()
    }
  }
}
