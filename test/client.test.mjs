import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const bundleSource = readFileSync(join(here, '..', 'client.js'), 'utf8')

/**
 * Load the compiled `client.js` bundle inside an isolated vm context.
 * Optionally appends internal helper exports to the factory return value so
 * tests exercise the exact compiled code without polluting the shipped bundle.
 */
function loadBundle({
  exposeHelpers = false,
  useLegacyStore = false,
  fetchImpl = async () => { throw new Error('unexpected fetch') },
} = {}) {
  let registered = null
  const styles = []
  const fakeDoc = {
    head: {
      querySelector: () => (styles.length > 0 ? styles[0] : null),
      append: (tag) => { styles.push(tag) },
    },
    createElement: () => ({
      textContent: '',
      attrs: {},
      setAttribute(name, value) { this.attrs[name] = value },
    }),
  }

  const fakeReact = {
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => [initial, () => {}],
  }
  const fakeJsx = {
    Fragment: Symbol('Fragment'),
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
  }
  const fakePrimitives = {
    Button: () => null,
    HoverCard: () => null,
    Menu: () => null,
    Modal: () => null,
    StateDot: () => null,
    Tooltip: () => null,
    IconPinFill16: () => null,
    IconPinOutline16: () => null,
    IconArchiveOutline20: () => null,
    IconBranchOutline16: () => null,
    IconCloseFill14: () => null,
    IconEditOutline16: () => null,
    IconEllipsisOutline16: () => null,
    IconFolderClose16: () => null,
    IconFolderOpen16: () => null,
    IconPlusOutline16: () => null,
    IconProjectAddOutline16: () => null,
    IconSearchOutline16: () => null,
    IconTrashOutline16: () => null,
    IconTriangleRightFill14: () => null,
  }
  const fakeStore = {
    defineStore: (cfg) => cfg,
  }

  const requireStub = (id) => {
    if (id === 'react') return fakeReact
    if (id === 'react/jsx-runtime') return fakeJsx
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return fakePrimitives
    if (id === '@deepseek-ai/dsh-client-runtime/client') {
      if (useLegacyStore) throw new Error('module not found')
      return fakeStore
    }
    if (id === '@deepseek-ai/dsh-client-store') return fakeStore
    throw new Error('unexpected require: ' + id)
  }

  let code = bundleSource
  if (exposeHelpers) {
    const marker = '      apply(ctx) {'
    assert.ok(code.includes(marker), 'expected apply(ctx) marker in client.js')
    code = code.replace(
      marker,
      '      _helpers: { normPath, isUnder, tailBelow, buildForest, statusOf, reconcileOrder, frontPinned, currentSessionId, fmt, relTime, absoluteTime },\n' + marker,
    )
  }

  const context = {
    window: {
      __ModuleLoader__: {
        load: (entry) => { registered = entry },
      },
    },
    document: fakeDoc,
    fetch: fetchImpl,
    console: { warn: () => {}, error: () => {} },
    URL,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Math,
    Error,
    Promise,
    JSON,
  }

  vm.runInNewContext(code, context, { filename: 'client.js' })
  assert.ok(registered !== null, 'bundle must call window.__ModuleLoader__.load')
  const module = registered.factory(requireStub)
  return { id: registered.id, module, styles }
}

function makeFakeContext(services) {
  const registrations = []
  const ctx = {
    get: (name) => services[name],
    sessions: services.sessions,
  }
  const slots = {
    inject: (_name, register) => { register() },
    register: (spec, component) => {
      registrations.push({ spec, component })
    },
  }
  services.slots = slots
  return { ctx, registrations }
}

const plain = (value) => (Array.isArray(value) ? [...value] : { ...value })

describe('client.js bundle loading and generation compat', () => {
  it('loads cleanly, registers expected id, and injects style once on re-apply', () => {
    const { id, module, styles } = loadBundle()
    assert.equal(id, 'dsh-workspace-nest')
    assert.equal(module.name, 'dsh-workspace-nest')
    assert.deepEqual(plain(module.inject), ['slots', 'workspaces', 'sessions'])

    const { ctx, registrations } = makeFakeContext({
      workspaces: {},
      sessions: { searchResultLimit: 20 },
    })
    module.apply(ctx)
    module.apply(ctx)
    assert.equal(styles.length, 1, 'style tag must be replaced rather than duplicated')
    assert.equal(registrations.length, 2)
    assert.equal(registrations[0].spec.name, 'sidebar.workspaces')
  })

  it('falls back to @deepseek-ai/dsh-client-store when runtime package is absent', () => {
    const { module } = loadBundle({ useLegacyStore: true })
    assert.equal(module.name, 'dsh-workspace-nest')
  })
})

describe('client.js pure tree, ordering, pinning, and formatting helpers', () => {
  const h = loadBundle({ exposeHelpers: true }).module._helpers

  it('normalizes paths and checks ancestry across trailing, duplicate, mixed, root, and UNC paths', () => {
    assert.equal(h.normPath('/'), '/')
    assert.equal(h.normPath('///'), '/')
    assert.equal(h.normPath('/projects/'), '/projects')
    assert.equal(h.normPath('/projects///app/'), '/projects/app')
    assert.equal(h.normPath('C:\\'), 'C:/')
    assert.equal(h.normPath('C:\\projects\\app\\'), 'C:/projects/app')
    assert.equal(h.normPath('\\\\server\\share\\dir\\'), '//server/share/dir')

    assert.equal(h.isUnder('/projects', '/projects/app'), true)
    assert.equal(h.isUnder('/projects/', '/projects/app'), true)
    assert.equal(h.isUnder('/projects', '/projects2'), false)
    assert.equal(h.isUnder('/', '/app'), true)
    assert.equal(h.isUnder('/', '/'), false)
    assert.equal(h.isUnder('C:\\', 'C:\\app'), true)
    assert.equal(h.isUnder('C:/projects', 'C:\\projects\\app'), true)
    assert.equal(h.isUnder('/a///', '/a/b'), true)
    assert.equal(h.isUnder('\\\\srv\\share', '\\\\srv\\share\\sub'), true)
    assert.equal(h.isUnder('\\\\srv\\share', '\\\\srv\\share2'), false)

    assert.equal(h.tailBelow('/a/b', '/a//b/c'), 'c')
    assert.equal(h.tailBelow('/a/b/', '/a/b/sub/leaf'), 'sub/leaf')
    assert.equal(h.tailBelow('/', '/app'), 'app')
    assert.equal(h.tailBelow('/x', '/y/z'), '/y/z')
  })

  it('buildForest handles multi-level nesting, orphans, trailing slashes, and duplicate ids', () => {
    const items = [
      { workspaceId: 'root', path: '/proj/' },
      { workspaceId: 'mid', path: '/proj/sub' },
      { workspaceId: 'leaf', path: '/proj/sub/deep' },
      { workspaceId: 'orphan', path: '/elsewhere/pkg' },
      { workspaceId: 'root', path: '/proj/sub/deep/dup' },
    ]
    const forest = h.buildForest(items)
    assert.deepEqual(
      plain(forest.roots.map((item) => item.workspaceId)),
      ['root', 'orphan'],
    )
    assert.equal(forest.parent.get('mid').workspaceId, 'root')
    assert.equal(forest.parent.get('leaf').workspaceId, 'mid')
    assert.equal(forest.parent.get('orphan'), undefined)
    assert.equal(forest.childrenOf.get('root').length, 1)
    assert.equal(forest.childrenOf.get('mid').length, 1)
  })

  it('reconcileOrder preserves stored order, deduplicates sessionIds, and handles null/prototype keys', () => {
    const byId = {
      a: { id: 'a', updatedAt: 10 },
      b: { id: 'b', updatedAt: 30 },
      c: { id: 'c', updatedAt: 20 },
      d: { id: 'd', updatedAt: 20 },
    }
    assert.deepEqual(
      plain(h.reconcileOrder(['a', 'b', 'c', 'd', 'c', 'toString'], ['a', 'missing', 'a'], byId)),
      ['a', 'b', 'c', 'd'],
    )
    assert.deepEqual(plain(h.reconcileOrder(['a', 'b'], null, byId)), ['b', 'a'])
    assert.deepEqual(plain(h.reconcileOrder(['a'], [], null)), [])
  })

  it('frontPinned promotes pinned sessions in pin-recency order without reordering unpinned items', () => {
    assert.deepEqual(plain(h.frontPinned(['a', 'b', 'c', 'd'], ['d', 'outside', 'b', 'd'])), ['d', 'b', 'a', 'c'])
    const orig = ['a', 'b']
    assert.equal(h.frontPinned(orig, []), orig)
    assert.equal(h.frontPinned(orig, ['other']), orig)
  })

  it('currentSessionId supports 0.1 current, 0.2 retainedBy.mainView, and null safety', () => {
    assert.equal(h.currentSessionId(undefined), undefined)
    assert.equal(h.currentSessionId(null), undefined)
    assert.equal(h.currentSessionId({ current: 's1', byId: {} }), 's1')
    assert.equal(
      h.currentSessionId({
        current: null,
        byId: {
          x: null,
          s2: { id: 's2', retainedBy: { mainView: 1 } },
        },
      }),
      's2',
    )
    assert.equal(h.currentSessionId({ byId: null }), undefined)
  })

  it('statusOf, fmt, relTime, and absoluteTime handle edge cases without NaN', () => {
    assert.equal(h.statusOf({ pendingInteraction: {}, running: true, completed: true }, false).state, 'warning')
    assert.equal(h.statusOf({ running: true, completed: true }, false).state, 'ongoing')
    assert.equal(h.statusOf({ completed: true }, false).state, 'done')
    assert.equal(h.statusOf({ completed: true }, true), null)
    assert.equal(h.statusOf({}, false), null)

    assert.equal(h.fmt('{a}-{b}-{c}', { a: 1, b: 'x' }), '1-x-{c}')
    assert.equal(h.relTime(NaN, Date.now()), '')
    assert.equal(h.relTime(1000, 2000), '刚刚')
    assert.equal(h.absoluteTime(NaN), '')
    assert.match(h.absoluteTime(Date.UTC(2026, 0, 2, 3, 4)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })
})

describe('client.js injected service verbs', () => {
  it('createChildWorkspace uses host route, falls back on 404/405, and rejects invalid responses', async () => {
    const calls = []
    const { module } = loadBundle({
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        const body = JSON.parse(init.body)
        if (body.name === 'ok') {
          return { ok: true, status: 200, json: async () => ({ ok: true, workspaceId: 'child-1' }) }
        }
        if (body.name === 'fallback') {
          return { ok: false, status: 404, json: async () => ({ ok: false }) }
        }
        if (body.name === 'missing-id') {
          return { ok: true, status: 200, json: async () => ({ ok: true }) }
        }
        return { ok: false, status: 500, json: async () => ({ ok: true, workspaceId: 'bad' }) }
      },
    })

    const { ctx, registrations } = makeFakeContext({
      workspaces: {
        createDirectory: async (parentPath, name) => parentPath + '/' + name,
        create: async ({ path }) => ({ workspaceId: 'fb:' + path }),
      },
      sessions: { searchResultLimit: 10 },
    })
    module.apply(ctx)
    const injected = registrations[0].spec.inject()

    const ok = await injected.createChildWorkspace({ workspaceId: 'p1', path: '/p' }, 'ok')
    assert.deepEqual(plain(ok), { workspaceId: 'child-1' })

    const fb = await injected.createChildWorkspace({ workspaceId: 'p1', path: '/p' }, 'fallback')
    assert.deepEqual(plain(fb), { workspaceId: 'fb:/p/fallback' })

    await assert.rejects(
      () => injected.createChildWorkspace({ workspaceId: 'p1', path: '/p' }, 'missing-id'),
      /创建子工作区失败/,
    )
    await assert.rejects(
      () => injected.createChildWorkspace({ workspaceId: 'p1', path: '/p' }, 'server-err'),
      /创建子工作区失败/,
    )
    assert.equal(calls.length, 4)
  })

  it('renameSession prefers 0.2 sessions.using and falls back to 0.1 sessions.binding', async () => {
    const events = []
    const { module } = loadBundle()

    const v2 = makeFakeContext({
      workspaces: {},
      sessions: {
        using: async (id, opts, fn) => {
          events.push(['using', id, opts.source])
          return fn({ binding: { session: { rename: async (title) => ({ ok: true, title }) } } })
        },
        searchResultLimit: 5,
      },
    })
    module.apply(v2.ctx)
    await v2.registrations[0].spec.inject().renameSession('s1', 'New')
    assert.deepEqual(events, [['using', 's1', 'workspaceOperation']])

    const v1 = makeFakeContext({
      workspaces: {},
      sessions: {
        binding: (id) => ({
          session: { rename: async (title) => { events.push(['binding', id, title]); return { ok: true } } },
        }),
        searchResultLimit: 5,
      },
    })
    module.apply(v1.ctx)
    await v1.registrations[0].spec.inject().renameSession('s2', 'Old')
    assert.deepEqual(events, [
      ['using', 's1', 'workspaceOperation'],
      ['binding', 's2', 'Old'],
    ])
  })
})
