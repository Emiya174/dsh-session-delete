/**
 * Browser half of the Session delete bundle.
 *
 * Adds one structured action to the shared Session context menu and one
 * `shell.overlay` confirmation dialog. The dialog owns the destructive step:
 * it shows a pending state while the Host closes an idle session and removes
 * its stored artifacts. The dialog keeps any failure visible for retry.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-session-delete-live',
  factory(require) {
    const React = require('react')
    const NS = 'sessionDelete'
    const dictionaries = {
      en: {
        'menu.delete': 'Delete session',
        'dialog.title': 'Delete session?',
        'dialog.message': 'Permanently delete the local session log for "{title}"? If this session is open, its view will close first. This cannot be undone.',
        'dialog.closeAndDelete': 'Close "{title}" and permanently delete its local session log? This cannot be undone.',
        'dialog.delete': 'Delete',
        'dialog.deleting': 'Deleting…',
        'dialog.cancel': 'Cancel',
        'session.untitled': 'Untitled',
        'toast.deleted': 'Session deleted.',
        'toast.deletedPending': 'Session deleted. Refresh this page to update the list.',
        'toast.failed': 'Could not delete the session.',
        'toast.live': 'DSH could not close this session here. Close the client or feature that owns it, then try again.',
        'toast.running': 'This session has active work. Stop it or wait for it to finish before deleting.',
        'toast.scheduled': 'Pause the scheduled tasks that use this session before deleting it.',
        'toast.closingFailed': 'The session did not close cleanly. Try again after it has closed.',
        'toast.deleteInProgress': 'Deletion is already in progress for this session.',
        'toast.retained': 'Another view or operation in this window is using this session. Close that view or wait for the operation to finish, then try again.',
        'toast.sidebarRetained': 'The right sidebar is still using this session. Cancel, close any open tabs in this session’s right sidebar, then try again.',
        'toast.locked': 'Another DSH process is writing this session. Close it before deleting this session.',
        'toast.notFound': 'The session log was not found.',
        'toast.unsupported': 'This storage backend does not support deleting sessions.',
      },
      zh: {
        'menu.delete': '删除会话',
        'dialog.title': '删除会话？',
        'dialog.message': '永久删除「{title}」的本地会话日志？如果这条会话正在打开，会先关闭它的视图。此操作无法撤销。',
        'dialog.closeAndDelete': '将先关闭「{title}」，再永久删除本地会话日志。此操作无法撤销。',
        'dialog.delete': '删除',
        'dialog.deleting': '正在删除…',
        'dialog.cancel': '取消',
        'session.untitled': '未命名',
        'toast.deleted': '会话已删除。',
        'toast.deletedPending': '会话已删除，请刷新当前页面以更新列表。',
        'toast.failed': '删除会话失败。',
        'toast.live': '此处无法关闭这条会话。请关闭管理它的客户端或功能，再试一次。',
        'toast.running': '这条会话还有任务在运行。请先停止任务，或等它结束后再删除。',
        'toast.scheduled': '有定时任务会向这条会话发送消息。请先暂停相应的定时任务，再删除会话。',
        'toast.closingFailed': '会话关闭时出错。请在会话关闭后重试。',
        'toast.deleteInProgress': '正在删除这条会话。',
        'toast.retained': '本窗口还有其他视图或操作正在使用这条会话。请关闭相应视图，或等操作结束后重试。',
        'toast.sidebarRetained': '右侧栏仍在使用这条会话。请点「取消」，关闭这条会话右侧栏中打开的标签页，再重试。',
        'toast.locked': '另一个 DSH 进程正在写入该会话，请先关闭它后再删除。',
        'toast.notFound': '未找到该会话日志。',
        'toast.unsupported': '当前存储后端不支持删除会话。',
      },
    }

    const refusal = (code) => Object.assign(new Error(code), { code })

    // The sidebar owns a reference even when collapsed. Its last mounted root
    // releases it after the selection changes. An open tab can keep it longer.
    async function waitForSidebarRelease(retention) {
      const { promise, resolve, reject } = Promise.withResolvers()
      const check = () => {
        const { referenceCount, retainedBy } = retention.getSnapshot()
        if (referenceCount === 0) resolve()
        else if (referenceCount !== retainedBy.sidebarView) reject(refusal('view-in-use'))
      }
      const unsubscribe = retention.subscribe(check)
      const timeout = setTimeout(() => reject(refusal('sidebar-in-use')), 3000)
      try {
        check()
        await promise
      } finally {
        unsubscribe()
        clearTimeout(timeout)
      }
    }

    async function prepareDeletion(ctx, sessionId, call) {
      const retention = ctx.sessions.retainInfo(sessionId)
      const isCurrent = () => {
        const { referenceCount, retainedBy } = retention.getSnapshot()
        const sidebarCount = retainedBy.sidebarView ?? 0
        if (referenceCount === sidebarCount) return false
        if (retainedBy.mainView === 1 && referenceCount === 1 + sidebarCount
          && ctx.uiWorkspace.mainReference?.sessionId === sessionId
          && typeof ctx.uiWorkspace.clearMain === 'function') return true
        throw refusal('view-in-use')
      }
      const inspect = async () => {
        const info = await call('inspect', sessionId)
        if (info.deletable !== true) throw refusal(info.reason)
      }
      const deleteAfterRelease = async () => {
        if (retention.getSnapshot().referenceCount > 0) await waitForSidebarRelease(retention)
        // A new owner can arrive between the zero-count notification and this continuation.
        if (retention.getSnapshot().referenceCount !== 0) throw refusal('view-in-use')
        return call('delete', sessionId)
      }

      await inspect()
      return {
        current: isCurrent(),
        async confirm() {
          if (isCurrent()) await inspect()
          if (!isCurrent()) return deleteAfterRelease()

          const panel = ctx.layout.panelInfo.getSnapshot().activePanelId
          // This is the pinned Workspace's archive navigation step. Each view
          // then releases its own reference, including the sidebar after unmount.
          ctx.uiWorkspace.clearMain()
          if (panel !== null) ctx.layout.selectPanel(panel)
          const navigation = ctx.layout.beginNavigation()
          try {
            return await deleteAfterRelease()
          } catch (error) {
            // A definite refusal leaves the target intact. Restore it only if
            // the user has not navigated elsewhere since we closed the view.
            if (!navigation.aborted && ['view-in-use', 'sidebar-in-use', 'session-running', 'session-scheduled', 'session-live', 'session-locked'].includes(error?.code)
              && ctx.sessions.list.getSnapshot().byId[sessionId] !== undefined) {
              ctx.uiWorkspace.openSession(sessionId)
              if (panel !== null) ctx.layout.selectPanel(panel)
            }
            throw error
          }
        },
      }
    }

    /** Small store for the one open confirmation request. */
    function createRequestStore() {
      let value = null
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        set(next) {
          value = next
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    /** Trash glyph used by the context menu contributor. */
    function TrashIcon() {
      return React.createElement('svg', {
        viewBox: '0 0 24 24',
        width: 14,
        height: 14,
        'aria-hidden': true,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
      React.createElement('path', { d: 'M4 7h16' }),
      React.createElement('path', { d: 'M9 7V4.5h6V7' }),
      React.createElement('path', { d: 'M6.5 7l.9 13h9.2l.9-13' }),
      React.createElement('path', { d: 'M10 11v6M14 11v6' }))
    }

    return {
      inject: ['contextMenus', 'sessions', 'uiWorkspace', 'layout', 'locale', 'slots', 'remoteAccess'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'session-delete: dictionaries')
        const t = ctx.locale.bind(NS)
        const requestStore = createRequestStore()
        let latestMenuRequest = 0

        const dangerInk = 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 75%, var(--dsw-alias-label-primary))'
        const styles = {
          dialog: {
            width: 'min(420px, calc(100% - 48px))', boxSizing: 'border-box', padding: 0, margin: 'auto',
            borderRadius: '12px', border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)',
            boxShadow: '0 16px 48px var(--dsw-alias-bg-mask-2)', font: 'inherit',
          },
          card: { padding: '20px 22px 18px', overflowWrap: 'anywhere' },
          title: { margin: '0 0 10px', fontSize: '16px', fontWeight: 600, lineHeight: 1.4 },
          message: { margin: '0 0 20px', fontSize: '14px', lineHeight: 1.6 },
          footer: { display: 'flex', justifyContent: 'flex-end', gap: '8px' },
          button: {
            padding: '7px 14px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l4)',
            background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer',
          },
        }

        function ConfirmDialog({ useDeleteRequest }) {
          const request = useDeleteRequest(value => value)
          return request && React.createElement(Confirmation, { key: request.id, request })
        }

        function Confirmation({ request }) {
          const dialogRef = React.useRef(null)
          React.useLayoutEffect(() => {
            const dialog = dialogRef.current
            // A native modal traps focus and returns it to the previous control.
            // Cancel is its first focusable element.
            dialog.showModal()
            return () => dialog.close()
          }, [])
          return React.createElement('dialog', {
            ref: dialogRef, style: styles.dialog, className: 'dsh-session-delete-dialog',
            'aria-labelledby': 'session-delete-title', 'aria-describedby': 'session-delete-message',
            'aria-busy': request.busy,
            onCancel: event => { event.preventDefault(); request.cancel() },
            onClick: event => { if (event.target === event.currentTarget) request.cancel() },
          },
          React.createElement('style', null, '.dsh-session-delete-dialog::backdrop { background: var(--dsw-alias-bg-mask-1); }'),
          React.createElement('div', { style: styles.card },
            React.createElement('h2', { id: 'session-delete-title', style: styles.title }, t('dialog.title')),
            React.createElement('p', { id: 'session-delete-message', style: styles.message }, t(request.messageKey, { title: request.title })),
            request.failure && React.createElement('p', { role: 'alert', style: { ...styles.message, color: dangerInk } }, request.failure),
            React.createElement('div', { style: styles.footer },
              React.createElement('button', {
                type: 'button', style: styles.button, disabled: request.busy, onClick: request.cancel,
              }, t('dialog.cancel')),
              React.createElement('button', {
                type: 'button', style: { ...styles.button, color: dangerInk }, disabled: request.busy, onClick: request.confirm,
              }, request.busy ? t('dialog.deleting') : t('dialog.delete')))))
        }

        const failureKey = (reason) => {
          if (reason === 'view-in-use') return 'toast.retained'
          if (reason === 'sidebar-in-use') return 'toast.sidebarRetained'
          if (reason === 'session-live') return 'toast.live'
          if (reason === 'session-running') return 'toast.running'
          if (reason === 'session-scheduled') return 'toast.scheduled'
          if (reason === 'session-close-failed') return 'toast.closingFailed'
          if (reason === 'delete-in-progress') return 'toast.deleteInProgress'
          if (reason === 'session-locked') return 'toast.locked'
          if (reason === 'session-not-found') return 'toast.notFound'
          if (reason === 'unsupported-location' || reason === 'unsupported-backend') return 'toast.unsupported'
          return 'toast.failed'
        }

        /**
         * Call the plugin's exact Host route.
         * @param action - inspect or delete.
         * @param sessionId - captured Session identity.
         * @returns endpoint value.
         */
        const call = async (action, sessionId) => {
          const response = await fetch('api/session-delete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, sessionId }),
          })
          let result
          try {
            result = await response.json()
          } catch {
            const error = new Error('session-delete transport failure')
            error.code = 'transport'
            throw error
          }
          if (result.ok !== true) {
            const error = new Error(result.error?.message || 'session-delete failure')
            error.code = result.error?.code
            throw error
          }
          return result.value
        }

        /** Open a confirmation for the exact row that supplied the menu action. */
        const requestDelete = async ({ sessionId, displayTitle }) => {
          if (requestStore.getSnapshot()?.busy) return
          const id = ++latestMenuRequest
          requestStore.set(null)
          let deletion
          try {
            deletion = await prepareDeletion(ctx, sessionId, call)
          } catch (error) {
            if (id === latestMenuRequest) ctx.contextMenus.notify(t(failureKey(error?.code)), false)
            return
          }
          if (id !== latestMenuRequest) return

          const rows = ctx.sessions.list.getSnapshot().byId
          const title = displayTitle || t('session.untitled')
          const ambiguous = !rows[sessionId]?.title || rows[sessionId].blank
            || Object.values(rows).some(row => row.id !== sessionId && (row.title === title || row.displayTitle === title))
          const canAct = () => {
            const current = requestStore.getSnapshot()
            return current?.id === id && !current.busy
          }
          const request = {
            id, busy: false, failure: null,
            title: ambiguous && title !== sessionId ? `${title} · ${sessionId}` : title,
            messageKey: deletion.current ? 'dialog.closeAndDelete' : 'dialog.message',
            cancel() { if (canAct()) requestStore.set(null) },
            async confirm() {
              if (!canAct()) return
              requestStore.set({ ...request, busy: true })
              try {
                await deletion.confirm()
              } catch (error) {
                requestStore.set({ ...request, failure: t(failureKey(error?.code)) })
                return
              }
              try {
                await ctx.sessions.refresh()
              } catch {
                // The deletion already committed. The catalog may still be catching up.
              }
              requestStore.set(null)
              const listed = ctx.sessions.list.getSnapshot().ids.includes(sessionId)
              ctx.contextMenus.notify(t(listed ? 'toast.deletedPending' : 'toast.deleted'), !listed)
            },
          }
          requestStore.set(request)
        }

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-delete.confirm',
          inject: () => ({ hooks: { deleteRequest: requestStore } }),
        }, ConfirmDialog))
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: 'sessionDelete.trash',
        }, TrashIcon))
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.delete',
          target: 'session',
          order: 700,
          resolve: (target) => {
            try {
              if (ctx.remoteAccess.source('session', target.sessionId, 'session-delete/delete').getSnapshot() !== true) {
                return []
              }
            } catch {
              return []
            }
            return [{
              id: 'delete',
              label: t('menu.delete'),
              icon: { key: 'sessionDelete.trash' },
              danger: true,
              separatorBefore: true,
              afterContent: true,
              run: () => requestDelete(target),
            }]
          },
        }), 'session-delete: session context menu')
      },
    }
  },
})
