import type { FastifyInstance } from 'fastify'
import type { IncomingHttpHeaders } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { browserGateway } from './runtime-pi.js'
import type { ModelConfig, Settings } from './settings.js'
import { id, uid } from './util.js'

const reply = z.discriminatedUnion('type', [
  z.object({ id: uid, type: z.literal('start'), status: z.number().int().min(200).max(599) }),
  z.object({ id: uid, type: z.literal('chunk'), text: z.string() }),
  z.object({ id: uid, type: z.literal('end') }),
  z.object({ id: uid, type: z.literal('error'), message: z.string().max(500) }),
])
type Frame = z.infer<typeof reply>
const disconnected = '客户端网关连接已断开，请保持发起任务的标签页打开并重试'
const MAX_TABS_PER_SESSION = 16
const MAX_STREAM_BUFFER_BYTES = 8 * 1024 * 1024

function connect(socket: WebSocket, valid: () => boolean) {
  const pending = new Map<string, (frame: Frame) => void>()
  let alive = true
  const heartbeat = setInterval(() => {
    if (!alive || !valid()) return socket.terminate()
    alive = false
    socket.ping()
  }, 20000)
  socket.on('pong', () => { alive = true })
  socket.on('error', () => socket.terminate())
  socket.on('close', () => {
    clearInterval(heartbeat)
    for (const [id, receive] of pending) receive({ id, type: 'error', message: disconnected })
  })
  socket.on('message', (data) => {
    try {
      const frame = reply.parse(JSON.parse(data.toString()))
      pending.get(frame.id)?.(frame)
    } catch {
      socket.terminate()
    }
  })

  // Only the SDK's JSON payload crosses this channel. The browser constructs
  // the URL and Authorization header from its own saved gateway settings.
  return ({ gatewayId, url, protocol }: ModelConfig, onFailure: (error: Error) => void): typeof fetch => async (input, init) => {
    const request = new Request(input, init)
    const body = await request.text()
    const signal = request.signal
    signal.throwIfAborted()
    const rid = id()
    return new Promise<Response>((resolve, reject) => {
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined
      let streamClosed = false
      const closeStream = () => {
        if (!stream || streamClosed) return
        streamClosed = true
        try { stream.close() } catch {}
      }
      const errorStream = (err: unknown) => {
        if (!stream || streamClosed) return
        streamClosed = true
        try { stream.error(err) } catch {}
      }
      const cleanup = () => {
        pending.delete(rid)
        signal.removeEventListener('abort', cancel)
      }
      const cancel = () => {
        cleanup()
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'cancel', id: rid }))
        if (signal.aborted) {
          errorStream(signal.reason)
          reject(signal.reason)
        }
      }
      const receive = (frame: Frame) => {
        if (frame.type === 'error') {
          cleanup()
          const error = new Error(frame.message)
          onFailure(error)
          if (stream) errorStream(error)
          else reject(error)
        } else if (frame.type === 'start' && !stream) {
          const status = frame.status
          if ([204, 205, 304].includes(status)) {
            receive({ id: rid, type: 'error', message: '客户端网关未返回内容' })
            return
          }
          const data = new ReadableStream<Uint8Array>(
            {
              start(controller) { stream = controller },
              cancel,
            },
            new ByteLengthQueuingStrategy({ highWaterMark: MAX_STREAM_BUFFER_BYTES }),
          )
          resolve(new Response(data, {
            status,
            headers: { 'Content-Type': status < 300 ? 'text/event-stream' : 'application/json' },
          }))
        } else if (frame.type === 'chunk' && stream && !streamClosed) {
          const chunkBuf = Buffer.from(frame.text)
          if (stream.desiredSize !== null && stream.desiredSize - chunkBuf.byteLength < -MAX_STREAM_BUFFER_BYTES) {
            receive({ id: rid, type: 'error', message: '客户端网关响应流积压超限，已中止' })
            return
          }
          try { stream.enqueue(chunkBuf) } catch {
            receive({ id: rid, type: 'error', message: '客户端网关响应流已关闭' })
          }
        } else if (frame.type === 'end' && stream) {
          cleanup()
          closeStream()
        } else {
          socket.terminate()
        }
      }
      if (socket.readyState !== WebSocket.OPEN || !valid()) {
        receive({ type: 'error', id: rid, message: disconnected })
        return
      }
      signal.addEventListener('abort', cancel, { once: true })
      pending.set(rid, receive)
      socket.send(JSON.stringify({ type: 'request', id: rid, gatewayId, url, protocol, body }))
    })
  }
}

export function installBrowserGateway(
  app: FastifyInstance,
  settings: Settings,
  cookie: (r: { headers: IncomingHttpHeaders }) => string,
) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  const tabs = new Map<string, { token: string; transport: ReturnType<typeof connect>; socket: WebSocket }>()
  app.server.on('upgrade', (req, socket, head) => {
    const parsedUrl = URL.parse(req.url || '/', 'http://localhost')
    if (!parsedUrl || parsedUrl.pathname !== '/api/browser-gateway') return
    const origin = req.headers.origin && URL.parse(req.headers.origin)
    const token = cookie(req)
    if (!origin || origin.host !== req.headers.host ||
        !['http:', 'https:'].includes(origin.protocol) || !settings.authenticated(token)) {
      socket.destroy()
      return
    }
    server.handleUpgrade(req, socket, head, ws => {
      // Bound max concurrent tabs per session token to prevent unbounded socket accumulation
      const sessionTabs = [...tabs.entries()].filter(([, v]) => v.token === token)
      if (sessionTabs.length >= MAX_TABS_PER_SESSION) {
        const [oldestKey, oldest] = sessionTabs[0]
        tabs.delete(oldestKey)
        try { oldest.socket.terminate() } catch {}
      }
      const tab = id()
      const transport = connect(ws, () => settings.authenticated(token))
      tabs.set(tab, { token, transport, socket: ws })
      ws.once('close', () => tabs.delete(tab))
      ws.send(JSON.stringify({ type: 'ready', tab }))
    })
  })
  app.addHook('preHandler', (req, _res, done) => {
    const tab = req.headers['x-xuande-tab']
    const client = typeof tab === 'string' && tabs.get(tab)
    if (client && client.token === cookie(req)) browserGateway.run(client.transport, done)
    else done()
  })
  app.addHook('preClose', async () => {
    for (const ws of server.clients) ws.terminate()
    server.close()
  })
  return (token: string) => {
    for (const client of tabs.values()) if (client.token === token) client.socket.terminate()
  }
}
