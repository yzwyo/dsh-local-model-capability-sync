/**
 * Plugin-page form for dsh-local-model-capability-sync.
 *
 * Registers into the Plugins page's `plugins.row.config` slot. The page owner
 * supplies the Host-backed `form` (config snapshot + revisioned mutate), so
 * saving here writes through DSH's normal config editor.
 */
window.__ModuleLoader__.load({
  id: 'dsh-local-model-capability-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ROW_KEY = 'dsh-local-model-capability-sync#local-model-capability-sync'

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '4px 0' },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', lineHeight: 1.6 },
      list: { display: 'flex', flexDirection: 'column', gap: '8px' },
      row: { display: 'flex', gap: '8px', alignItems: 'center' },
      input: {
        flex: '1 1 auto', minWidth: 0, height: '34px', padding: '0 10px',
        borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        font: 'inherit', outline: 'none',
      },
      button: {
        height: '34px', padding: '0 12px', borderRadius: '6px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)', font: 'inherit', whiteSpace: 'nowrap',
      },
      primary: {
        height: '34px', padding: '0 16px', borderRadius: '6px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-brand-primary)', background: 'transparent',
        color: 'var(--dsw-alias-brand-primary)', font: 'inherit', fontWeight: 600,
      },
      actions: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' },
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: '13px' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '13px' },
      note: { color: 'var(--dsw-alias-label-caption)', fontSize: '13px' },
    }

    function EndpointForm(props) {
      const view = props.view
      const form = props.form
      const snapshot = form ? form.state : undefined
      const status = snapshot ? snapshot.status : 'loading'
      const revision = snapshot ? snapshot.revision : undefined
      const accepted = snapshot && snapshot.value && Array.isArray(snapshot.value.endpoints)
        ? snapshot.value.endpoints.map((entry) => String(entry))
        : []
      const acceptedKey = JSON.stringify(accepted)
      const [draft, setDraft] = React.useState(() => accepted)
      const [dirty, setDirty] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState('')
      const [saved, setSaved] = React.useState(false)

      React.useEffect(() => {
        if (!dirty) setDraft(accepted)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [acceptedKey, revision])

      if (view === 'summary') return '配置要读取上下文长度的本地 API 地址，可添加多个。'

      if (!form || status === 'loading') {
        return h('p', { style: styles.note }, '正在读取插件配置…')
      }
      if (status === 'unavailable') {
        return h('p', { style: styles.error }, '当前 DSH 没有向页面提供这个插件的配置表单。')
      }

      const markDirty = (next) => {
        setDraft(next)
        setDirty(true)
        setSaved(false)
        setError('')
      }
      const update = (index, value) => {
        const next = draft.slice()
        next[index] = value
        markDirty(next)
      }
      const add = () => markDirty([...draft, ''])
      const remove = (index) => markDirty(draft.filter((_, position) => position !== index))
      const save = async () => {
        if (!form || saving) return
        setSaving(true)
        setError('')
        setSaved(false)
        try {
          const endpoints = draft.map((entry) => entry.trim()).filter((entry) => entry.length > 0)
          const acceptedWrite = await form.mutate(
            [{ op: 'set', path: ['endpoints'], value: endpoints }],
            revision,
          )
          if (acceptedWrite) {
            setDraft(endpoints)
            setDirty(false)
            setSaved(true)
          } else {
            setError('保存未生效：配置可能已被其他操作修改，请核对后重试。')
          }
        } catch (cause) {
          setError(`保存失败：${String((cause && cause.message) || cause)}`)
        } finally {
          setSaving(false)
        }
      }

      const writable = snapshot.writable !== false
      return h('div', { style: styles.root },
        h('p', { style: styles.hint },
          '填写本机推理引擎的 API 地址（可带端口，像 http://127.0.0.1:8081 或 http://127.0.0.1:8081/v1 都可以）。',
          '启动 DSH 或新建会话时，插件会读取这些地址的 /v1/models 接口，并把上下文长度、输出上限（仅在服务端上报时）和思考模式档位写回对应模型；服务端未上报输出上限时会移除此前写入的 maxTokens。'),
        h('div', { style: styles.list },
          draft.length === 0
            ? h('p', { style: styles.note }, '还没有添加地址。留空时插件仍会自动跟随 llm-pi-ai 中配置的本机 provider。')
            : draft.map((value, index) => h('div', { key: index, style: styles.row },
              h('input', {
                type: 'text',
                value,
                placeholder: 'http://127.0.0.1:8081/v1',
                'aria-label': `API 地址 ${index + 1}`,
                spellCheck: false,
                style: styles.input,
                disabled: !writable || saving,
                onChange: (event) => update(index, event.target.value),
              }),
              h('button', {
                type: 'button',
                style: styles.button,
                disabled: !writable || saving,
                onClick: () => remove(index),
              }, '删除'),
            ))),
        h('div', { style: styles.actions },
          h('button', {
            type: 'button',
            style: styles.button,
            disabled: !writable || saving,
            onClick: add,
          }, '＋ 添加地址'),
          h('button', {
            type: 'button',
            style: styles.primary,
            disabled: !writable || saving || !dirty,
            onClick: save,
          }, saving ? '保存中…' : '保存'),
          saved && !dirty ? h('span', { style: styles.ok }, '已保存；新建会话或重启 DSH 后生效') : null,
          dirty ? h('span', { style: styles.note }, '有未保存的修改') : null,
        ),
        error.length > 0 ? h('p', { style: styles.error }, error) : null,
        !writable ? h('p', { style: styles.note }, '当前配置为只读，无法在页面中保存。') : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
        }, EndpointForm))
      },
    }
  },
})
