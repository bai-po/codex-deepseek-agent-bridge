window.__ModuleLoader__.load({
  id: 'dsh-agent-bridge',
  factory(require) {
    const React = require('react')
    const id = 'agent-bridge-console'
    const title = () => 'Agent Bridge 控制台'
    /* shared-console */

    function Console() {
      const host = React.useRef(null)
      React.useEffect(() => {
        const node = host.current
        const shadow = node.shadowRoot ?? node.attachShadow({ mode: 'open' })
        const sheet = new CSSStyleSheet()
        sheet.replaceSync(consoleStyles)
        shadow.adoptedStyleSheets = [sheet]
        const page = document.createElement('div')
        page.className = 'bridge-page'
        page.innerHTML = consoleMarkup
        shadow.replaceChildren(page)
        const controller = new AbortController()
        const dispose = mountBridgeConsole(page, {
          externalLabel: '在外部浏览器打开',
          openLink: async () => false,
          async api(route, body) {
            const post = body !== undefined
            const response = await fetch(new URL('/agent-bridge-console/api/' + route, document.baseURI), {
              credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
              method: post ? 'POST' : 'GET',
              headers: { 'x-agent-bridge-console': '1', ...(post && { 'content-type': 'application/json' }) },
              ...(post && { body: JSON.stringify(body) }),
            })
            const result = await response.json()
            if (!response.ok || result.ok !== true) {
              throw Object.assign(new Error(result.error?.message ?? '本机控制台暂不可用'), { code: result.error?.code })
            }
            return result.value
          },
        })
        return () => { dispose(); controller.abort() }
      }, [])
      return React.createElement('div', { ref: host, style: {
        display: 'block', flex: '1', overflow: 'auto', minHeight: 0, width: '100%', height: '100%',
      } })
    }

    function Icon({ size = 16 } = {}) {
      return React.createElement('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
      React.createElement('rect', { x: 3, y: 4, width: 18, height: 16, rx: 3 }),
      React.createElement('path', { d: 'm7 9 3 3-3 3m6 0h4' }))
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        ctx.effect(() => ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: id }, Console)), 'agent-bridge: console panel')
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id, order: 3, label: title }, Icon)), 'agent-bridge: sidebar entry')
        ctx.inject(['sidebarRightTabs'], scope => {
          scope.effect(() => scope.sidebarRightTabs.register({ id, kind: id, title,
            guide: [{ id: 'open', order: 60, title, icon: Icon }],
          }), 'agent-bridge: sidebar shortcut')
          function Shortcut() {
            return React.createElement('button', { type: 'button', onClick: () => ctx.layout.selectPanel(id) }, '转到 Agent Bridge 控制台')
          }
          scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () =>
            scope.slots.register({ name: 'sidebar.right.pane.tab', key: id }, Shortcut)), 'agent-bridge: shortcut body')
        })
      },
    }
  },
})
