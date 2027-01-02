import type { GatewayEntry } from './client'

const prefix = 'xuande.gateway.'
const baseUrl = (url: string) => url.replace(/\/+$/, '')

// An empty key is still an explicit local opt-in for this exact gateway URL.
export function localKey({ id, url }: Pick<GatewayEntry, 'id' | 'url'>): string | undefined {
  try {
    const raw = localStorage.getItem(prefix + id)
    if (!raw) return
    const saved = JSON.parse(raw)
    if (saved.url === baseUrl(url) && typeof saved.key === 'string') return saved.key
  } catch {
    // Missing or unreadable local settings never authorize a request.
    return
  }
}

export function saveLocalGateway(gateway: GatewayEntry, key: string) {
  if (gateway.requestFrom !== 'client') return forgetGateway(gateway.id)
  const url = baseUrl(gateway.url)
  localStorage.setItem(prefix + gateway.id, JSON.stringify({ url, key: key || localKey(gateway) || '' }))
}

export function forgetGateway(id: string) {
  localStorage.removeItem(prefix + id)
}

type GatewayRequest = {
  type: 'request'
  id: string
  gatewayId: string
  url: string
  protocol: 'chat' | 'responses'
  body: string
}

async function loopbackPermissionDenied() {
  try {
    const permission = await navigator.permissions.query({ name: 'loopback-network' as PermissionName })
    return permission.state === 'denied'
  } catch {
    // Older browsers may not expose this permission through the Permissions API.
    return false
  }
}

async function forward(ws: WebSocket, task: GatewayRequest, signal: AbortSignal) {
  const send = (frame: object) => {
    if (!signal.aborted && ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ id: task.id, ...frame }))
  }
  let readingResponse = false
  let loopback = false
  let endpoint = ''
  try {
    const key = localKey({ id: task.gatewayId, url: task.url })
    if (key === undefined) {
      send({ type: 'error', message: '请先在当前浏览器编辑并保存此客户端网关，确认地址及密钥' })
      return
    }
    const path = task.protocol === 'chat' ? '/chat/completions' : '/responses'
    const url = new URL(baseUrl(task.url) + path)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      send({ type: 'error', message: '客户端网关仅支持 http:// 或 https:// 地址' })
      return
    }
    endpoint = url.host
    loopback = /^(?:127(?:\.\d+){3}|localhost|\[::1\])$/.test(url.hostname)
    const options: RequestInit & { targetAddressSpace?: 'loopback' } = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
      },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      body: task.body,
      signal,
      ...(loopback && url.protocol === 'http:' && 'targetAddressSpace' in Request.prototype
        ? { targetAddressSpace: 'loopback' }
        : {}),
    }
    const response = await fetch(url, options)
    readingResponse = true
    send({ type: 'start', status: response.status })
    if (!response.ok) {
      // Redact echoed keys even when split between multiple network chunks.
      const error = await response.text()
      const text = key ? error.replaceAll(key, '***') : error
      send({ type: 'chunk', text: text.slice(0, 16384) })
    } else if (response.body) {
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        for (let i = 0; i < value.length;) {
          while (ws.bufferedAmount > 1024 * 1024 && !signal.aborted)
            await new Promise(resolve => setTimeout(resolve, 20))
          signal.throwIfAborted()
          let end = Math.min(value.length, i + 65536)
          if (end < value.length && value.codePointAt(end - 1)! > 0xffff) end--
          send({ type: 'chunk', text: value.slice(i, end) })
          i = end
        }
      }
    }
    send({ type: 'end' })
  } catch {
    if (signal.aborted) return
    let message: string
    if (readingResponse) {
      message = '浏览器读取网关响应时连接中断'
    } else if (loopback && await loopbackPermissionDenied()) {
      message = '浏览器禁止本站访问本机网关。请在本站的站点权限中允许访问本地网络或回环网络，然后重试'
    } else {
      message = '浏览器无法连接模型网关。请在 F12 控制台查看拦截原因，并检查网关地址及 CORS 设置'
      if (loopback) message += '。请确认当前设备上的网关正在运行，并允许本站访问本地网络'
    }
    send({ type: 'error', message: endpoint ? message + '（' + endpoint.slice(0, 180) + '）' : message })
  }
}

let connection: WebSocket | undefined
let ready: Promise<string>

function openChannel(ws: WebSocket): Promise<string> {
  const active = new Map<string, AbortController>()
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      resolve('')
      ws.close()
    }, 5000)
    ws.onmessage = ({ data }) => {
      let frame: any
      try {
        frame = JSON.parse(String(data))
      } catch {
        return
      }
      if (frame.type === 'ready') {
        clearTimeout(timer)
        resolve(frame.tab)
      } else if (frame.type === 'cancel') {
        active.get(frame.id)?.abort()
      } else if (frame.type === 'request') {
        const controller = new AbortController()
        active.set(frame.id, controller)
        void forward(ws, frame, controller.signal).finally(() => active.delete(frame.id))
      }
    }
    ws.onclose = () => {
      clearTimeout(timer)
      resolve('')
      for (const controller of active.values()) controller.abort()
    }
  })
}

export function closeBrowserGateway() {
  if (connection) {
    try { connection.close() } catch {}
    connection = undefined
  }
}

export async function browserHeaders(): Promise<Record<string, string>> {
  // Don't require WebSocket support for server-only installations.
  let hasLocalGateway = false
  try {
    hasLocalGateway = Object.keys(localStorage).some(name => name.startsWith(prefix))
  } catch {
    return {}
  }
  if (!hasLocalGateway) return {}
  if (!connection || connection.readyState >= WebSocket.CLOSING) {
    const url = new URL('/api/browser-gateway', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    connection = new WebSocket(url)
    ready = openChannel(connection)
  }
  const tab = await ready
  return tab ? { 'X-XuanDe-Tab': tab } : {}
}
