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

async function forward(ws: WebSocket, task: GatewayRequest, signal: AbortSignal) {
  const send = (frame: object) => {
    if (!signal.aborted && ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ id: task.id, ...frame }))
  }
  try {
    const key = localKey({ id: task.gatewayId, url: task.url })
    if (key === undefined) {
      send({ type: 'error', message: '请先在当前浏览器编辑并保存此客户端网关，确认地址及密钥' })
      return
    }
    const path = task.protocol === 'chat' ? '/chat/completions' : '/responses'
    const response = await fetch(baseUrl(task.url) + path, {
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
    })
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
    send({ type: 'error', message: '浏览器请求网关失败，请检查网络、地址、跨域许可（CORS）和 HTTPS 设置' })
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
      const frame = JSON.parse(data)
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

export async function browserHeaders(): Promise<Record<string, string>> {
  // Don't require WebSocket support for server-only installations.
  if (!Object.keys(localStorage).some(name => name.startsWith(prefix))) return {}
  if (!connection || connection.readyState >= WebSocket.CLOSING) {
    const url = new URL('/api/browser-gateway', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    connection = new WebSocket(url)
    ready = openChannel(connection)
  }
  const tab = await ready
  return tab ? { 'X-XuanDe-Tab': tab } : {}
}
