import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const idle = { deletable: true }
const running = { deletable: false, reason: 'session-running' }
const locked = { ok: false, error: { code: 'session-locked' } }

function fixture() {
  const rows = { A: { id: 'A', title: 'Review' }, B: { id: 'B', title: 'Review' } }
  const committed = new Set()
  const state = {
    current: 'A', panel: null, owners: new Set(), closed: [], deletions: [], notices: [], refreshes: 0,
    inspect: () => idle, remove: () => ({ ok: true }),
  }
  let navigation = new AbortController()
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: state.panel }) },
    selectPanel(panel) { navigation.abort(); state.panel = panel },
    beginNavigation() { navigation.abort(); navigation = new AbortController(); return navigation.signal },
  }
  const sidebar = new Set()
  const observers = new Map()
  const publish = id => { for (const listener of observers.get(id) ?? []) listener() }
  const navigate = id => {
    const previous = state.current
    state.current = id
    layout.selectPanel(null)
    publish(previous)
    publish(id)
  }
  const retention = id => {
    const retainedBy = {}
    if (state.current === id) retainedBy.mainView = 1
    if (sidebar.has(id)) retainedBy.sidebarView = 1
    if (state.owners.has(id)) retainedBy.workspaceOperation = 1
    return { referenceCount: Object.keys(retainedBy).length, retainedBy }
  }
  state.setSidebar = (id, retained) => {
    if (retained) sidebar.add(id)
    else sidebar.delete(id)
    publish(id)
  }
  state.subscribers = id => observers.get(id)?.size ?? 0
  let menu, requestStore
  const ctx = {
    effect: install => install(),
    locale: { register() {}, bind: () => key => key },
    remoteAccess: { source: () => ({ getSnapshot: () => true }) },
    contextMenus: {
      register(entry) { if (entry.target === 'session') menu = entry },
      notify(message, success) { state.notices.push([message, success]) },
    },
    slots: {
      inject: (_slot, install) => install(),
      register(entry) { if (entry.name === 'shell.overlay') requestStore = entry.inject().hooks.deleteRequest },
    },
    sessions: {
      retainInfo: id => ({
        getSnapshot: () => retention(id),
        subscribe(listener) {
          if (!observers.has(id)) observers.set(id, new Set())
          const listeners = observers.get(id)
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }),
      list: { getSnapshot: () => ({ ids: Object.keys(rows), byId: rows }) },
      refresh() { state.refreshes++; for (const id of committed) delete rows[id] },
    },
    layout,
    uiWorkspace: {
      get mainReference() { return state.current && { sessionId: state.current } },
      openSession: navigate,
      clearMain() {
        const id = state.current
        state.closed.push(id)
        navigate(undefined)
        state.afterClose?.(id)
      },
    },
  }
  const fetch = async (path, init) => {
    assert.equal(path, 'api/session-delete')
    assert.equal(init.method, 'POST')
    const { action, sessionId } = JSON.parse(init.body)
    if (action === 'inspect') return Response.json({ ok: true, value: await state.inspect(sessionId) })
    assert.equal(action, 'delete')
    state.deletions.push([sessionId, retention(sessionId).referenceCount])
    const result = await state.remove(sessionId)
    if (result.ok) committed.add(sessionId)
    return Response.json(result)
  }
  const load = ({ factory }) => factory(name => { assert.equal(name, 'react'); return {} }).apply(ctx)
  runInNewContext(source, { window: { __ModuleLoader__: { load } }, fetch, setTimeout, clearTimeout }, { filename: 'client.js' })
  state.open = id => menu.resolve({ sessionId: id, displayTitle: rows[id].title }).find(item => item.id === 'delete').run()
  state.request = () => requestStore.getSnapshot()
  state.navigate = navigate
  return state
}

test('opening and cancelling a current-session confirmation leave its view and log alone', async () => {
  const f = fixture()
  await f.open('A')
  const request = f.request()
  assert.equal(request.messageKey, 'dialog.closeAndDelete')
  assert.match(request.title, /\bA\b/)
  assert.deepEqual(f.closed, [])
  request.cancel()
  await request.confirm()
  assert.equal(f.request(), null)
  assert.equal(f.current, 'A')
  assert.deepEqual(f.deletions, [])
})

test('confirm releases the main view before one deletion, then refreshes the list', async () => {
  const f = fixture()
  const started = Promise.withResolvers(), reply = Promise.withResolvers()
  f.remove = () => { started.resolve(); return reply.promise }
  await f.open('A')
  const request = f.request()
  const finishing = request.confirm()
  await started.promise
  assert.equal(f.request().busy, true)
  await request.confirm()
  request.cancel()
  await f.open('B')
  assert.equal(f.request().id, request.id)
  assert.deepEqual(f.closed, ['A'])
  assert.deepEqual(f.deletions, [['A', 0]])
  assert.equal(f.refreshes, 0)
  reply.resolve({ ok: true })
  await finishing
  assert.equal(f.current, undefined)
  assert.equal(f.request(), null)
  assert.equal(f.refreshes, 1)
  assert.deepEqual(f.notices, [['toast.deleted', true]])
})

test('a later menu target wins even when the first inspection finishes last', async () => {
  const f = fixture()
  const slow = Promise.withResolvers()
  f.inspect = id => id === 'A' ? slow.promise : idle
  const openingA = f.open('A')
  await f.open('B')
  const latest = f.request()
  assert.equal(latest.messageKey, 'dialog.message')
  assert.match(latest.title, /\bB\b/)
  slow.resolve(idle)
  await openingA
  assert.equal(f.request(), latest)
  await latest.confirm()
  assert.equal(f.current, 'A')
  assert.deepEqual(f.closed, [])
  assert.deepEqual(f.deletions, [['B', 0]])
})

test('switching to another session during the confirmation recheck keeps that selection', async () => {
  const f = fixture()
  await f.open('A')
  const reply = Promise.withResolvers()
  f.inspect = () => reply.promise
  const finishing = f.request().confirm()
  f.navigate('B')
  reply.resolve(idle)
  await finishing
  assert.deepEqual(f.closed, [])
  assert.equal(f.current, 'B')
  assert.deepEqual(f.deletions, [['A', 0]])
})

for (const [cause, message] of [['work', 'toast.running'], ['another owner', 'toast.retained']]) {
  test(`${cause} blocks both the menu preflight and confirmation without closing the view`, async () => {
    const f = fixture()
    const block = () => cause === 'work' ? (f.inspect = () => running) : f.owners.add('A')
    block()
    await f.open('A')
    assert.equal(f.request(), null)
    assert.deepEqual(f.notices, [[message, false]])
    f.inspect = () => idle
    f.owners.clear()
    await f.open('A')
    if (cause === 'work') block()
    else f.inspect = () => { block(); return idle }
    await f.request().confirm()
    assert.equal(f.request().failure, message)
    assert.equal(f.request().busy, false)
    assert.equal(f.current, 'A')
    assert.deepEqual(f.closed, [])
    assert.deepEqual(f.deletions, [])
  })
}

test('a reference acquired during release blocks the host delete and restores the view', async () => {
  const f = fixture()
  await f.open('A')
  f.afterClose = id => f.owners.add(id)
  await f.request().confirm()
  assert.equal(f.request().failure, 'toast.retained')
  assert.equal(f.current, 'A')
  assert.deepEqual(f.closed, ['A'])
  assert.deepEqual(f.deletions, [])
})

test('a background target that becomes current before confirmation closes only its own view', async () => {
  const f = fixture()
  await f.open('B')
  const request = f.request()
  f.navigate('B')
  await request.confirm()
  assert.deepEqual(f.closed, ['B'])
  assert.deepEqual(f.deletions, [['B', 0]])
})

test('an unselected sidebar finishing unmount allows deleting its row without moving the current view', async () => {
  const f = fixture()
  f.setSidebar('B', true)
  await f.open('B')
  assert.equal(f.request().messageKey, 'dialog.message')
  const finishing = f.request().confirm()
  assert.equal(f.subscribers('B'), 1)
  assert.deepEqual(f.deletions, [])
  f.setSidebar('B', false)
  await finishing
  assert.deepEqual(f.deletions, [['B', 0]])
  assert.deepEqual(f.closed, [])
  assert.equal(f.current, 'A')
  assert.equal(f.subscribers('B'), 0)
})

test('reopening the target immediately after sidebar release prevents deletion', async () => {
  const f = fixture()
  f.setSidebar('A', true)
  const closed = Promise.withResolvers()
  f.afterClose = closed.resolve
  await f.open('A')
  const finishing = f.request().confirm()
  await closed.promise
  assert.equal(f.subscribers('A'), 1)
  f.setSidebar('A', false)
  f.navigate('A')
  await finishing
  assert.equal(f.request().failure, 'toast.retained')
  assert.equal(f.current, 'A')
  assert.deepEqual(f.deletions, [])
  assert.equal(f.subscribers('A'), 0)
})

test('a retained sidebar tab keeps its session, restores the selection, and allows retry after release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  f.setSidebar('A', true)
  const closed = Promise.withResolvers()
  f.afterClose = closed.resolve
  await f.open('A')
  const finishing = f.request().confirm()
  await closed.promise
  assert.equal(f.subscribers('A'), 1)
  t.mock.timers.runAll()
  await finishing
  assert.equal(f.request().failure, 'toast.sidebarRetained')
  assert.equal(f.current, 'A')
  assert.deepEqual(f.deletions, [])
  assert.equal(f.subscribers('A'), 0)
  f.setSidebar('A', false)
  await f.request().confirm()
  assert.deepEqual(f.deletions, [['A', 0]])
})

for (const switched of [false, true]) {
  test(`a host refusal keeps its error and ${switched ? 'respects later navigation' : 'restores the session and panel'}`, async () => {
    const f = fixture()
    f.panel = 'settings'
    await f.open('A')
    const started = Promise.withResolvers(), reply = Promise.withResolvers()
    f.remove = () => { started.resolve(); return reply.promise }
    const finishing = f.request().confirm()
    await started.promise
    assert.equal(f.current, undefined)
    assert.equal(f.panel, 'settings')
    if (switched) f.navigate('B')
    reply.resolve(locked)
    await finishing
    assert.equal(f.request().failure, 'toast.locked')
    assert.equal(f.request().busy, false)
    assert.equal(f.current, switched ? 'B' : 'A')
    assert.equal(f.panel, switched ? null : 'settings')
    assert.equal(f.refreshes, 0)
    assert.deepEqual(f.deletions, [['A', 0]])
  })
}
