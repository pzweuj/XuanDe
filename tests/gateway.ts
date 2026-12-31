import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { IncomingHttpHeaders } from 'node:http'
export interface RequestLog {
  headers: IncomingHttpHeaders
  url: string
  body: any
  payload: any
  raw: string
}
type GatewayReply = string | { fileContent: unknown[] | Record<string, unknown> } | { text: string; finishReason: 'length' | 'stop' }
export async function gateway(reply: (request: RequestLog) => GatewayReply | Promise<GatewayReply>) {
  const calls: RequestLog[] = []
  const server = createServer(async (req, res) => {
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin)
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type')
      if (req.method === 'OPTIONS') {
        res.writeHead(204).end()
        return
      }
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw),
      url = req.url!
    const fileTask = body.tools?.some((t: any) => (t.function?.name ?? t.name) === 'read_task_file')
    const read = (body.messages ?? body.input)?.find((m: any) => m.role === 'tool' || m.type === 'function_call_output')
    if (fileTask && !read) return sendFileTool(res, 'read_task_file', {}, !!body.input)
    const input = read && fileTask ? read.output ?? read.content : body.messages?.at(-1)?.content ?? body.input?.at(-1)?.content
    const content = Array.isArray(input) ? input.map((i) => i.text).join('') : input
    let payload
    try {
      payload = JSON.parse(content)
    } catch {
      payload = content
    }
    const request = { url, raw, body, payload, headers: req.headers }
    calls.push(request)
    try {
      const result = await reply(request)
      if (typeof result === 'object' && 'fileContent' in result) {
        return sendFileTool(res, 'write_task_file', { content: result.fileContent }, !!body.input)
      }
      const text = typeof result === 'string' ? result : result.text
      if (res.destroyed) return
      if (fileTask && typeof result === 'string') return sendFileTool(res, 'write_task_file', { content: text }, !!body.input)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (url.endsWith('/responses')) respond(res, text)
      else {
        for (const [delta, finish_reason] of [
          [{ role: 'assistant', content: text }, null],
          [{}, typeof result === 'string' ? 'stop' : result.finishReason],
        ]) {
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'mock',
                object: 'chat.completion.chunk',
                model: body.model,
                choices: [{ index: 0, delta, finish_reason }],
              }) +
              '\n\n',
          )
        }
        res.write('data: [DONE]\n\n')
      }
      res.end()
    } catch {
      res.writeHead(500)
      res.end('mock failure')
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/custom/v1',
    calls,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
function respond(res: ServerResponse, text: string) {
  const item = { type: 'message', id: 'msg_1', role: 'assistant', content: [] }
  const end = {
    ...item,
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  for (const event of [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: end },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [end] } },
  ])
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
}

export function sendFileTool(res: ServerResponse, name: string, args: object, responses = false) {
  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const id = 'call_' + name + Math.random().toString(36).slice(2)
  const fn = { name, arguments: JSON.stringify(args) }
  if (responses) {
    const item = { type: 'function_call', id, call_id: id, ...fn }
    for (const event of [
      { type: 'response.created', response: { id: 'resp_' + id } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: fn.arguments },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + id, status: 'completed', output: [item] } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  } else {
    const tool_calls = [{ index: 0, id, type: 'function', function: fn }]
    for (const [delta, finish_reason] of [[{ role: 'assistant', tool_calls }, null], [{}, 'tool_calls']]) {
      res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    }
  }
  res.end('data: [DONE]\n\n')
}
