/**
 * The Web half of archive purge: a "Delete permanently" row action on archived
 * sessions, plus a confirmation dialog before anything is removed.
 *
 * Deliberately framework-free: the dialog is plain DOM appended to
 * `document.body` rather than a React view in a Client slot. A slot-backed
 * dialog depends on a seat that may mount late or not at all, and a silent
 * no-op there is indistinguishable from a broken action. Plain DOM makes the
 * click, the dialog, and the request independent of any React or slot state.
 *
 * @module dsh-archive-purge/client
 */

(function () {
  'use strict';

  window.__ModuleLoader__.load({
    id: 'dsh-archive-purge',
    factory(require) {
      /** Locale namespace owned by this bundle. */
      const NS = 'archive-purge';

      /** Simplified Chinese dictionary (the key-set source of truth). */
      const zh = {
        'menu.deletePermanently': '彻底删除',
        'confirm.title': '彻底删除这个已归档会话？',
        'confirm.desc': '“{title}”的对话记录、投影缓存和工作区归档条目将被永久删除。',
        'confirm.warning': '此操作不可撤销，无法从回收站恢复。',
        'confirm.action': '彻底删除',
        'confirm.cancel': '取消',
        'confirm.pending': '正在删除…',
        'toast.deleted': '已彻底删除',
        'toast.notArchived': '只有已归档的会话才能被彻底删除',
      };

      /** English dictionary. */
      const en = {
        'menu.deletePermanently': 'Delete permanently',
        'confirm.title': 'Permanently delete this archived session?',
        'confirm.desc': 'The conversation log, projection cache, and workspace archive entry for “{title}” will be deleted.',
        'confirm.warning': 'This cannot be undone and is not recoverable from a trash folder.',
        'confirm.action': 'Delete permanently',
        'confirm.cancel': 'Cancel',
        'confirm.pending': 'Deleting…',
        'toast.deleted': 'Permanently deleted',
        'toast.notArchived': 'Only archived sessions can be permanently deleted',
      };

      /** Apply `{name}` placeholders one level deep. */
      function format(template, params) {
        if (!params) return template;
        return String(template).replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
      }

      /**
       * Invoke the Host's `archivePurge/purge` Remote over the shared Connection
       * carrier. Written as a plain RPC call because this bundle ships as
       * hand-written JavaScript, which cannot carry the decorator that generates
       * a typed namespace client.
       * @param {object} ctx - plugin context.
       * @param {string} sessionId - archived session to delete.
       * @returns {Promise<object>} the Host outcome.
       */
      async function purgeSession(ctx, sessionId) {
        const response = await ctx.connection.rpc.call('/api', 'archivePurge/purge', {
          args: { request: { sessionId } },
        });
        if (response.ok !== true) {
          const detail = response.error ?? {};
          const error = new Error(detail.message || 'Purge failed');
          error.code = detail.code;
          throw error;
        }
        return response.value;
      }

      /** Host theme tokens with literal fallbacks, so the dialog is legible in either theme. */
      const TOKENS = {
        elevated: 'var(--dsw-alias-bg-elevated, #FFFFFF)',
        border: 'var(--dsw-alias-border-subtle, rgba(0,0,0,0.12))',
        text: 'var(--dsw-alias-text-primary, #111827)',
        muted: 'var(--dsw-alias-text-secondary, #6B7280)',
        danger: 'var(--dsw-alias-bg-danger-strong, #D92D20)',
        dangerText: 'var(--dsw-alias-text-on-danger, #FFFFFF)',
        dangerSubtle: 'var(--dsw-alias-bg-danger-subtle, #FDECEC)',
        dangerInk: 'var(--dsw-alias-text-danger, #B42318)',
      };

      /**
       * Show a plain-DOM confirmation modal. Nothing is deleted unless the user
       * presses the destructive button.
       * @param {object} ctx - plugin context (for the Remote call).
       * @param {object} request - sessionId, title, and the translate function.
       * @returns {void}
       */
      function showDialog(ctx, request) {
        const { text, title } = request;
        // One dialog at a time: a second click replaces the first request.
        document.querySelectorAll('[data-archive-purge-dialog]').forEach(node => node.remove());

        const scrim = document.createElement('div');
        scrim.setAttribute('data-archive-purge-dialog', '');
        Object.assign(scrim.style, {
          position: 'fixed', inset: '0', zIndex: '2147483000',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(0, 0, 0, 0.45)',
        });

        const panel = document.createElement('div');
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', 'true');
        Object.assign(panel.style, {
          minWidth: '360px', maxWidth: '460px', padding: '20px 22px',
          borderRadius: '12px', background: TOKENS.elevated,
          border: '1px solid ' + TOKENS.border,
          boxShadow: '0 18px 48px rgba(0, 0, 0, 0.28)',
          color: TOKENS.text,
          fontFamily: 'inherit', fontSize: '13px', lineHeight: '1.6',
        });

        const heading = document.createElement('h2');
        heading.textContent = text('confirm.title');
        Object.assign(heading.style, { margin: '0 0 10px', fontSize: '15px', fontWeight: '600' });

        const body = document.createElement('p');
        body.textContent = format(text('confirm.desc'), { title });
        Object.assign(body.style, { margin: '0 0 6px', color: TOKENS.muted });

        const warn = document.createElement('p');
        warn.textContent = text('confirm.warning');
        Object.assign(warn.style, { margin: '0 0 16px', fontSize: '12px', color: TOKENS.muted });

        const errorLine = document.createElement('div');
        errorLine.setAttribute('role', 'alert');
        Object.assign(errorLine.style, {
          display: 'none', margin: '0 0 14px', padding: '8px 10px',
          borderRadius: '8px', fontSize: '12px',
          background: TOKENS.dangerSubtle, color: TOKENS.dangerInk,
        });

        const footer = document.createElement('div');
        Object.assign(footer.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' });

        const cancelButton = document.createElement('button');
        cancelButton.type = 'button';
        cancelButton.textContent = text('confirm.cancel');
        Object.assign(cancelButton.style, {
          padding: '7px 14px', borderRadius: '8px', fontSize: '13px', fontWeight: '500',
          cursor: 'pointer', font: 'inherit',
          border: '1px solid ' + TOKENS.border,
          background: 'transparent', color: TOKENS.text,
        });

        const confirmButton = document.createElement('button');
        confirmButton.type = 'button';
        confirmButton.textContent = text('confirm.action');
        Object.assign(confirmButton.style, {
          padding: '7px 14px', borderRadius: '8px', fontSize: '13px', fontWeight: '500',
          cursor: 'pointer', font: 'inherit',
          border: '1px solid transparent',
          background: TOKENS.danger, color: TOKENS.dangerText,
        });

        let busy = false;
        let settled = false;

        const close = () => {
          if (busy || settled) return;
          settled = true;
          document.removeEventListener('keydown', onKey, true);
          scrim.remove();
        };

        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            close();
          }
        };

        const fail = (message) => {
          busy = false;
          confirmButton.disabled = false;
          cancelButton.disabled = false;
          confirmButton.textContent = text('confirm.action');
          errorLine.textContent = message;
          errorLine.style.display = 'block';
        };

        const confirm = () => {
          if (busy) return;
          busy = true;
          confirmButton.disabled = true;
          cancelButton.disabled = true;
          confirmButton.textContent = text('confirm.pending');
          errorLine.style.display = 'none';
          purgeSession(ctx, request.sessionId).then(() => {
            settled = true;
            document.removeEventListener('keydown', onKey, true);
            scrim.remove();
            // The sidebar renders a snapshot pulled by `sessions.refresh()`, so a
            // server-side delete stays invisible until the list is re-pulled —
            // the deleted row would keep sitting under the ungrouped bucket.
            if (ctx.sessions && typeof ctx.sessions.refresh === 'function') {
              void Promise.resolve(ctx.sessions.refresh()).catch((error) => {
                console.warn('[archive-purge] session list refresh failed:', error);
              });
            }
            if (ctx.contextMenus && typeof ctx.contextMenus.notify === 'function') {
              ctx.contextMenus.notify(text('toast.deleted'), true);
            }
          }).catch((error) => {
            if (error && error.code === 'archive-purge/not-archived') {
              fail(text('toast.notArchived'));
              return;
            }
            fail(error instanceof Error ? error.message : String(error));
          });
        };

        cancelButton.addEventListener('click', close);
        confirmButton.addEventListener('click', confirm);
        scrim.addEventListener('mousedown', (event) => {
          if (event.target === scrim) close();
        });
        document.addEventListener('keydown', onKey, true);

        footer.appendChild(cancelButton);
        footer.appendChild(confirmButton);
        panel.appendChild(heading);
        panel.appendChild(body);
        panel.appendChild(warn);
        panel.appendChild(errorLine);
        panel.appendChild(footer);
        scrim.appendChild(panel);
        document.body.appendChild(scrim);

        try {
          confirmButton.focus();
        } catch (_) {
          // Focus is a convenience; a policy that refuses it must not fail the dialog.
        }
      }

      return {
        inject: ['connection', 'contextMenus', 'locale', 'sessions', 'workspaces'],
        apply(ctx) {
          ctx.effect(() => ctx.locale.register(NS, 'zh', zh), 'archive-purge: zh locale');
          ctx.effect(() => ctx.locale.register(NS, 'en', en), 'archive-purge: en locale');
          const t = ctx.locale.bind(NS);

          ctx.effect(() => ctx.contextMenus.register({
            id: 'archivePurge.purge',
            target: 'session',
            order: 700,
            observe: ({ sessionId }) => [ctx.workspaces.list, ctx.locale],
            resolve(target) {
              const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds
                .includes(target.sessionId);
              if (!archived) return [];
              return [{
                id: 'purge',
                label: t('menu.deletePermanently'),
                icon: { key: 'archive-purge.trash' },
                danger: true,
                separatorBefore: true,
                run: () => {
                  try {
                    showDialog(ctx, {
                      sessionId: target.sessionId,
                      title: target.displayTitle,
                      text: t,
                    });
                  } catch (error) {
                    console.error('[archive-purge] could not open the confirmation dialog:', error);
                  }
                },
              }];
            },
          }), 'archive-purge: delete-permanently menu');
        },
      };
    },
  });
})();
