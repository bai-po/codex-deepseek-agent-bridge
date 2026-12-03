import { loopbackHttpUrl } from './lib/contracts.mjs'
import { discoverHub, loopbackJson } from './lib/loopback.mjs'

const proxyPrefix = '/agent-bridge-console/api'
const reads = new Map([
  ['v2/console/sessions', ['view']], ['v2/routing', []], ['v2/models', []],
  ['v2/communications', ['offset', 'limit']], ['v2/logs', []],
  ['v2/maintenance', ['side', 'sessionId', 'period', 'from', 'to']],
])
const writes = new Set(['v2/console/access', 'v2/routing', 'v2/console/sessions/connect',
  'v2/console/tasks/release', 'v2/session/create', 'v2/maintenance/cleanup'])
const browserHeader = 'x-agent-bridge-console'

function respond(status, value) {
  return Response.json(value, { status, headers: {
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  } })
}

function failure(status, code, message) {
  return respond(status, { ok: false, error: { code, message } })
}

async function jsonBody(req) {
  if (!/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '')) throw new Error()
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength
    if (size > 256 * 1024) throw new Error()
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
  return body
}

export function registerConsoleLauncher(ctx, { stateDir, token, getOrigin }) {
  const authorize = request => ctx.connection.authorizeIndex(request, { writeHead() {}, end() {} })

  async function forward(route, body) {
    const endpoint = await discoverHub(stateDir)
    const base = loopbackHttpUrl(endpoint?.baseUrl)
    if (!base) throw Object.assign(new Error('本机 Agent Bridge Hub 尚未就绪。'), { code: 'bridge/not-ready' })
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    return loopbackJson(new URL(route, base), { token: token(), body,
      timeoutMs: route === 'v2/session/create' ? 60_000 : 15_000 })
  }

  const disposeAccess = ctx.webServer.register({
    kind: 'exact',
    path: '/agent-bridge-console/access',
    async resource(request, peer) {
      if (!loopbackHttpUrl(getOrigin()) || request.method !== 'GET' || new URL(request.url).search ||
          request.headers.get('x-agent-bridge-console') !== '1') return respond(403, { message: '控制台只接受本机宿主的打开请求。' })
      const admitted = peer === undefined
        ? authorize(request)
        : peer.principal?.kind === 'owner' && !peer.disposed
      if (!admitted) return respond(401, { message: '请先登录 DeepSeek Harness。' })
      try {
        return respond(200, await forward('v2/console/access', {}))
      } catch {
        return respond(503, { message: '无法生成控制台链接，请检查本机 Hub。' })
      }
    },
  })

  async function proxy(req) {
    const origin = loopbackHttpUrl(getOrigin())?.origin
    if (!origin || typeof req.url !== 'string' || req.url.length > 4096 || !req.url.startsWith(proxyPrefix + '/') ||
        req.headers[browserHeader] !== '1' || (req.headers.origin && req.headers.origin !== origin) ||
        req.headers['sec-fetch-site'] === 'cross-site') {
      return failure(403, 'console/local-only', '控制台只接受本机宿主的同源请求。')
    }
    const url = new URL(req.url, origin)
    const path = url.pathname.slice(proxyPrefix.length + 1)
    const post = req.method === 'POST'
    const allowed = reads.get(path)
    const keys = [...url.searchParams.keys()]
    if (url.origin !== origin || !url.pathname.startsWith(proxyPrefix + '/') ||
        (post ? !writes.has(path) || url.search
          : req.method !== 'GET' || !allowed || keys.some(key => !allowed.includes(key)) || new Set(keys).size !== keys.length)) {
      return failure(404, 'console/route-not-allowed', '此请求不在控制台 API 范围内。')
    }
    // Authenticate with the DSH browser session. Never pass the query, Cookie
    // or Authorization headers on to the Hub.
    if (!authorize(new Request(origin + url.pathname, { headers: req.headers }))) {
      return failure(401, 'console/unauthorized', '请先登录 DeepSeek Harness。')
    }
    let body
    if (post) {
      try { body = await jsonBody(req) }
      catch { return failure(400, 'request/bad-request', '控制台请求需要有效的 JSON 对象。') }
    }
    try {
      return respond(200, { ok: true, value: await forward(path + url.search, body) })
    } catch (error) {
      const status = error.status
      if (status >= 400 && status < 500) return failure(status, error.code, error.message)
      return failure(503, 'bridge/not-ready', '本机 Agent Bridge Hub 暂不可用，请检查服务状态。')
    }
  }

  let disposeProxy
  try {
    disposeProxy = ctx.webServer.register({ kind: 'prefix', path: proxyPrefix,
      async handler(req, res) {
        let response
        try { response = await proxy(req) }
        catch { response = failure(400, 'request/bad-request', '控制台请求无效。') }
        res.writeHead(response.status, Object.fromEntries(response.headers))
        res.end(await response.text())
      },
    })
  } catch (error) {
    disposeAccess()
    throw error
  }
  return () => { disposeProxy(); disposeAccess() }
}
