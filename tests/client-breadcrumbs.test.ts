import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

type Picker = (props: { open: boolean }) => void
type Crumb = { label: string; title?: string; onClick: () => void }

const source = readFileSync(new URL('../client/index.js', import.meta.url), 'utf8')

// Render the registered client in memory. No DOM, React dependency or SSH connection.
async function mountPicker() {
  const load = vi.fn()
  const document = { createElement: () => ({ dataset: {} }), head: { appendChild() {} } }
  const window = { __ModuleLoader__: { load }, addEventListener() {} }
  runInNewContext(source, { window, document, setTimeout, clearTimeout })

  const listRemoteDir = vi.fn(async () => ({ ok: true, value: [] }))
  const service = {
    listRemoteDir,
    listHosts: async () => ({ ok: true, value: { hosts: { dev: { id: 'dev' } } } }),
    listPlaceholders: async () => ({ ok: true, value: [] }),
  }
  const slots = new Map<string, Picker>()
  const effects: unknown[] = []
  const controls = new Map()
  const crumbs: Crumb[] = []
  const state: unknown[] = []
  let cursor = 0
  const react = {
    Component: class {},
    useEffect() {},
    useRef: (current: unknown) => ({ current }),
    useState(initial: unknown) {
      const index = cursor++
      if (index === state.length) state.push(initial)
      return [state[index], (value: unknown) => { state[index] = value }]
    },
    createElement(type: unknown, props: { key?: string; title?: string; className?: string; onClick: () => void }, label: string) {
      if (typeof type === 'function' && !type.prototype?.render) return type(props)
      if (props?.className === 'dri-crumb') crumbs.push({ label, ...props })
      if (props?.key) controls.set(props.key, props)
      if (props?.title) controls.set(props.title, props)
      if (type === 'input') controls.set(props.className, props)
    },
  }
  load.mock.calls[0][0].factory(() => react).apply({
    get: () => service,
    effect: (start: () => unknown) => effects.push(start()),
    remote: { $mount() {}, $on() {} },
    slots: {
      inject: (_: string, start: () => Iterable<unknown>) => Array.from(start() ?? []),
      register: ({ name }: { name: string }, component: Picker) => { slots.set(name, component) },
    },
  })
  await Promise.all(effects)
  function render() {
    cursor = 0
    crumbs.length = 0
    controls.clear()
    slots.get('sidebar.workspaces.directoryFlow')!({ open: true })
    return controls
  }
  return { render, crumbs, listRemoteDir }
}

it('keeps hidden parent directories in breadcrumb titles and navigation targets', async () => {
  const { render, crumbs, listRemoteDir } = await mountPicker()
  render().get('dev').onClick()
  render().get('编辑路径').onClick()
  render().get('dri-pathInput').onChange({ target: { value: '/base/team/a/b/c/d' } })
  render().get('dri-pathInput').onKeyDown({ key: 'Enter', preventDefault() {} })
  render()

  expect(crumbs.map(item => item.label)).toEqual(['/', 'a', 'b', 'c', 'd'])
  crumbs[2].onClick()
  expect(listRemoteDir).toHaveBeenLastCalledWith('dev', '/base/team/a/b')
  expect(crumbs[2].title).toBe('/base/team/a/b')

  render()
  expect(crumbs.map(item => item.label)).toEqual(['/', 'base', 'team', 'a', 'b'])
  crumbs[0].onClick()
  expect(listRemoteDir).toHaveBeenLastCalledWith('dev', '/')
})
