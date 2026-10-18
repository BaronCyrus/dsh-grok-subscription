import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import { zh } from '../src/locales.js'

const require = createRequire(import.meta.url)
const AVAILABLE_AT = Date.parse('2026-10-18T19:16:25.489Z')
const fill = (template, values) => Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, value), template)
const tick = () => new Promise(resolve => { setImmediate(resolve) })

/**
 * The built VersionCard under a minimal hook runtime, so an update click can be
 * followed without a DOM: the elements come back as plain objects. The bundle
 * registers once per process, so it is loaded once and each test gets its own
 * hook state.
 */
let active
function loadVersionCard() {
  const element = (type, props) => ({ type, props: props ?? {} })
  const react = {
    Component: class {},
    useState(initial) {
      const state = active
      const index = state.index++
      if (!(index in state.values)) state.values[index] = initial
      return [state.values[index], value => { state.values[index] = typeof value === 'function' ? value(state.values[index]) : value }]
    },
    useRef(initial) {
      const index = active.index++
      return (active.values[index] ??= { current: initial })
    },
    useEffect(effect, deps) {
      const index = active.index++
      const previous = active.effects[index]
      if (previous === undefined || deps.some((value, at) => value !== previous[at])) {
        active.effects[index] = deps
        effect()
      }
    },
  }
  const jsx = { jsx: element, jsxs: element, Fragment: 'fragment' }
  const bundle = new URL('../lib/client.js', import.meta.url)
  let registration
  globalThis.window = { __ModuleLoader__: { load: definition => { registration = definition } } }
  try {
    delete require.cache[bundle.pathname]
    require(bundle.pathname)
    return registration.factory(id => (id === 'react' ? react : id === 'react/jsx-runtime' ? jsx : {})).VersionCard
  } finally {
    delete globalThis.window
  }
}

const VersionCard = loadVersionCard()

function cardRenderer() {
  const state = { index: 0, values: [], effects: [] }
  return props => {
    active = state
    state.index = 0
    try { return VersionCard(props) } finally { active = undefined }
  }
}

const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === 'object' ? [tree, ...nodes(tree.props.children)] : []
const text = tree => Array.isArray(tree) ? tree.map(text).join('') : typeof tree === 'string' || typeof tree === 'number' ? String(tree) : tree && typeof tree === 'object' ? text(tree.props.children) : ''

/** Renders the card, clicks Update once the version has loaded, and renders the outcome. */
async function updateWith(result) {
  const render = cardRenderer()
  const answers = {
    'plugin/version': { current: '2.0.8', latest: '2.0.9', updateAvailable: true, install: { kind: 'npm', profile: 'desktop' }, fetchedAt: 1 },
    'plugin/update': result,
  }
  const props = { call: async endpoint => structuredClone(answers[endpoint]), t: key => zh[key] }
  render(props)
  await tick()
  const updateButton = () => nodes(render(props)).find(node => node.type === 'button' && text(node) === zh.versionUpdate)
  updateButton().props.onClick()
  await tick()
  const tree = render(props)
  return { text: text(tree), updateButton: nodes(tree).find(node => node.type === 'button' && text(node) === zh.versionUpdate) }
}

test('an update pnpm still holds back says when it can run and keeps the button', async () => {
  const card = await updateWith({ version: '2.0.9', profile: 'desktop', pending: true, availableAt: AVAILABLE_AT })
  const time = new Date(AVAILABLE_AT).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  assert.ok(card.text.includes(fill(zh.versionCoolingUntil, { version: '2.0.9', time })))
  assert.equal(card.text.includes(fill(zh.versionUpdated, { version: '2.0.9' })), false)
  assert.equal(card.text.includes(zh.versionUpdateFailed), false)
  assert.ok(card.updateButton, 'the update can be tried again once the wait is over')
})

test('a hold-back without a known time still reads as a wait, not a failure', async () => {
  const card = await updateWith({ version: '2.0.9', profile: 'desktop', pending: true })
  assert.ok(card.text.includes(fill(zh.versionCooling, { version: '2.0.9' })))
  assert.equal(card.text.includes(zh.versionUpdateFailed), false)
})

test('a completed update still reports the installed version', async () => {
  const card = await updateWith({ version: '2.0.9', profile: 'desktop' })
  assert.ok(card.text.includes(fill(zh.versionUpdated, { version: '2.0.9' })))
  assert.equal(card.text.includes(fill(zh.versionCooling, { version: '2.0.9' })), false)
})
