import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

// Run with the Desktop Electron executable and ELECTRON_RUN_AS_NODE=1.
// To check an older client, pipe `git show <tag>:client.js` into the same command with --client-stdin.
const install = process.env.DSH_INSTALL_DIR
assert.ok(install, 'Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh package')
const sidebarFile = join(dirname(install), 'dsh-client-ui-sidebar-right', 'lib', 'client.js')
const deleteFile = new URL('../client.js', import.meta.url)
const sidebarSource = readFileSync(sidebarFile, 'utf8')
const deleteSource = readFileSync(process.argv.includes('--client-stdin') ? 0 : deleteFile, 'utf8')
const requireDsh = createRequire(join(install, 'package.json'))
const noop = () => {}

function snapshot(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    set(next) { value = next; for (const listener of listeners) listener() },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
}

// These renderer modules are only referenced by UI components. The test uses the
// rightbar seat's injected hooks and mountView, exactly as a committed root would.
const renderModules = new Set(['react', 'react/jsx-runtime', 'react-dom',
  '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-dockkit'])
function requireClient(name) {
  if (renderModules.has(name)) return {}
  if (name === '@deepseek-ai/dsh-client-store') return {
    createSnapshotStore: snapshot, defineStore: () => ({}),
    notifySubscribers(listeners) { for (const listener of listeners) listener() },
  }
  return requireDsh(name)
}

function installClient(source, filename, ctx, fetch) {
  const load = ({ factory }) => factory(requireClient).apply(ctx)
  runInNewContext(source, {
    window: { __ModuleLoader__: { load }, setTimeout, clearTimeout },
    fetch, setTimeout, clearTimeout, AbortController, AbortSignal, queueMicrotask,
  }, { filename })
}

// In-memory host and reference allocator. The installed sidebar owns all decisions
// about when to retain, withdraw a view, and release its reference after unmount.
function fixture(t) {
  const target = 'session-A'
  const rows = { [target]: { id: target, title: 'Review' }, 'session-B': { id: 'session-B', title: 'Other' } }
  const refs = new Map()
  const retention = snapshot()
  function publish() {
    const retainedBy = Object.create(null)
    for (const source of refs.values()) retainedBy[source] = (retainedBy[source] ?? 0) + 1
    retention.set(Object.freeze({ referenceCount: refs.size, retainedBy: Object.freeze(retainedBy) }))
  }
  publish()
  const sessions = {
    list: { getSnapshot: () => ({ ids: Object.keys(rows), byId: rows }) },
    refresh: noop,
    retainInfo(id) { assert.equal(id, target); return retention },
    retain(id, { source }) {
      assert.equal(id, target)
      const ref = { sessionId: id, ready: Promise.resolve(), release() { if (refs.delete(ref)) publish() } }
      refs.set(ref, source)
      publish()
      return ref
    },
  }
  const current = snapshot({ key: target })
  let navigation = new AbortController()
  const layout = {
    panelInfo: snapshot({ activePanelId: null }),
    selectPanel(activePanelId) { navigation.abort(); this.panelInfo.set({ activePanelId }) },
    beginNavigation() { navigation.abort(); navigation = new AbortController(); return navigation.signal },
  }
  const uiWorkspace = {
    mainReference: sessions.retain(target, { source: 'mainView' }),
    clearMain() {
      const previous = this.mainReference
      this.mainReference = undefined
      previous.release()
      current.set({ key: undefined })
      layout.selectPanel(null)
    },
    openSession(id) { this.mainReference = sessions.retain(id, { source: 'mainView' }); current.set({ key: id }) },
  }
  const slots = new Map(), menus = new Map(), notices = [], calls = []
  const disposers = []
  t.after(() => { for (const dispose of disposers.reverse()) dispose() })
  const ctx = {
    sessions, uiWorkspace, layout, uiSession: { adapter: { current } },
    effect(install) { const dispose = install() ?? noop; disposers.push(dispose); return dispose },
    reflect: { provide(name, value) { ctx[name] = value; return noop } },
    get(name) { return this[name] },
    locale: { register: () => noop, bind: () => key => key },
    shortcuts: { register: () => noop },
    remoteAccess: { source: () => ({ getSnapshot: () => true }) },
    contextMenus: {
      register(entry) { menus.set(entry.id, entry); return noop },
      notify(message, success) { notices.push([message, success]) },
    },
    slots: {
      inject(_name, install) { const result = install(); if (result?.next) Array.from(result); return noop },
      register(slot) { slots.set(slot.name, slot); return noop },
    },
  }
  const fetch = async (url, init) => {
    assert.equal(url, 'api/session-delete')
    assert.equal(init.method, 'POST')
    const { action, sessionId } = JSON.parse(init.body)
    assert.ok(Object.hasOwn(rows, sessionId))
    calls.push({ action, sessionId, count: retention.getSnapshot().referenceCount })
    if (action === 'inspect') return Response.json({ ok: true, value: { deletable: true } })
    assert.equal(action, 'delete')
    delete rows[sessionId]
    return Response.json({ ok: true, value: {} })
  }
  installClient(sidebarSource, sidebarFile, ctx)
  installClient(deleteSource, deleteFile.pathname, ctx, fetch)
  const sidebar = slots.get('rightbar').inject()
  const request = slots.get('shell.overlay').inject().hooks.deleteRequest
  const openMenu = () => menus.get('session.delete').resolve({ sessionId: target, displayTitle: rows[target].title })
    .find(item => item.id === 'delete').run()
  return { target, sidebar, request, openMenu, retention, current, rows, notices, calls }
}

test('a current idle session is deleted only after the shipped sidebar releases its last committed mount', async t => {
  const f = fixture(t)
  const views = f.sidebar.hooks.views
  const [view] = views.getSnapshot()
  assert.equal(view.sessionId, f.target)
  assert.equal(view.selected, true)
  const firstUnmount = f.sidebar.mountView(view.reference)
  const lastUnmount = f.sidebar.mountView(view.reference)
  const owners = () => ({ ...f.retention.getSnapshot().retainedBy })
  const deletions = () => f.calls.filter(call => call.action === 'delete')
  assert.deepEqual(owners(), { mainView: 1, sidebarView: 1 })

  await f.openMenu()
  const initial = f.request.getSnapshot()
  assert.ok(initial, `Expected a confirmation for mainView + sidebarView, got ${JSON.stringify(f.notices)}`)
  assert.equal(initial.messageKey, 'dialog.closeAndDelete')
  initial.cancel()
  await initial.confirm()
  assert.equal(f.request.getSnapshot(), null)
  assert.equal(f.current.getSnapshot().key, f.target)
  assert.deepEqual(owners(), { mainView: 1, sidebarView: 1 })
  assert.deepEqual(deletions(), [])

  await f.openMenu()
  const finishing = f.request.getSnapshot().confirm()
  await nextTurn()
  assert.equal(f.current.getSnapshot().key, undefined)
  assert.equal(views.getSnapshot().length, 0)
  assert.deepEqual(owners(), { sidebarView: 1 })
  assert.deepEqual(deletions(), [])
  firstUnmount()
  await nextTurn()
  assert.deepEqual(owners(), { sidebarView: 1 })
  assert.deepEqual(deletions(), [])
  lastUnmount()
  await finishing
  assert.deepEqual(owners(), {})
  assert.deepEqual(deletions(), [{ action: 'delete', sessionId: f.target, count: 0 }])
  assert.equal(f.request.getSnapshot(), null)
  assert.deepEqual(Object.keys(f.rows), ['session-B'])
  assert.deepEqual(f.notices, [['toast.deleted', true]])
})

test('an initialized keepMounted tab keeps its background view until its occurrence closes', async t => {
  const f = fixture(t)
  const views = f.sidebar.hooks.views
  const [view] = views.getSnapshot()
  const unmount = f.sidebar.mountView(view.reference)
  const occurrence = new AbortController()
  view.retainTab('tab1', occurrence.signal)

  await f.openMenu()
  const request = f.request.getSnapshot()
  assert.ok(request, `Expected a confirmation, got ${JSON.stringify(f.notices)}`)
  const finishing = request.confirm()
  await nextTurn()
  const [background] = views.getSnapshot()
  assert.equal(background.selected, false)
  assert.equal(background.reference, view.reference)
  assert.deepEqual({ ...f.retention.getSnapshot().retainedBy }, { sidebarView: 1 })
  assert.ok(f.calls.every(call => call.action === 'inspect'))

  occurrence.abort()
  assert.equal(views.getSnapshot().length, 0)
  assert.equal(f.retention.getSnapshot().referenceCount, 1)
  assert.ok(f.calls.every(call => call.action === 'inspect'))
  unmount()
  await finishing
  assert.deepEqual(f.calls.filter(call => call.action === 'delete'), [{ action: 'delete', sessionId: f.target, count: 0 }])
})
