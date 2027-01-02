// Lightweight OpenAI Chat Completions & Responses client tailored for @earendil-works/pi-ai.
// Replaces the ~405 KB full `openai` SDK in the production bundle with a ~100-line fetch + SSE client.

export class APIError extends Error {
  status: number
  headers: Headers
  error: unknown
  body: string

  constructor(status: number, error: unknown, rawBody: string, headers: Headers) {
    const detail =
      error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : rawBody.slice(0, 400)
    super(detail ? `${status} ${detail}` : `${status} status code`)
    this.name = 'APIError'
    this.status = status
    this.headers = headers
    this.error = error
    this.body = rawBody
  }
}

interface RequestOptions {
  signal?: AbortSignal | null
  timeout?: number
  headers?: Record<string, string>
}

interface ClientConfig {
  apiKey?: string
  baseURL?: string
  defaultHeaders?: Record<string, string>
  fetch?: typeof fetch
  dangerouslyAllowBrowser?: boolean
}

async function* parseSseJson(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal | null,
): AsyncGenerator<unknown, void, unknown> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let sepIdx: number
      while ((sepIdx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const matchLen = buf[sepIdx] === '\r' ? 4 : 2
        const block = buf.slice(0, sepIdx)
        buf = buf.slice(sepIdx + matchLen)
        const dataLines: string[] = []
        for (const rawLine of block.split(/\r?\n/)) {
          if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).replace(/^ /, ''))
          }
        }
        if (!dataLines.length) continue
        const payload = dataLines.join('\n').trim()
        if (!payload || payload === '[DONE]') return
        yield JSON.parse(payload)
      }
    }
    const tail = (buf + decoder.decode()).trim()
    if (tail) {
      const dataLines = tail
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
      const payload = dataLines.join('\n').trim()
      if (payload && payload !== '[DONE]') yield JSON.parse(payload)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
}

function makePromiseWithResponse<T>(executor: () => Promise<{ data: T; response: Response }>) {
  let cached: Promise<{ data: T; response: Response }> | undefined
  const run = () => (cached ??= executor())
  const wrapped = run().then((res) => res.data) as Promise<T> & {
    withResponse: () => Promise<{ data: T; response: Response }>
  }
  wrapped.withResponse = run
  return wrapped
}

export default class OpenAI {
  private readonly apiKey: string
  private readonly baseURL: string
  private readonly defaultHeaders: Record<string, string>
  private readonly fetchImpl: typeof fetch

  readonly chat = {
    completions: {
      create: (params: Record<string, unknown>, opts?: RequestOptions) =>
        this.post('/chat/completions', params, opts),
    },
  }

  readonly responses = {
    create: (params: Record<string, unknown>, opts?: RequestOptions) =>
      this.post('/responses', params, opts),
  }

  constructor(config: ClientConfig = {}) {
    this.apiKey = config.apiKey ?? ''
    this.baseURL = (config.baseURL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
    this.defaultHeaders = { ...(config.defaultHeaders ?? {}) }
    this.fetchImpl = config.fetch ?? globalThis.fetch
  }

  private post(path: string, params: Record<string, unknown>, opts?: RequestOptions) {
    return makePromiseWithResponse(async () => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...this.defaultHeaders,
        ...(opts?.headers ?? {}),
      }
      if (this.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
        headers.Authorization = `Bearer ${this.apiKey}`
      }
      if (params.stream !== false && !Object.keys(headers).some((k) => k.toLowerCase() === 'accept')) {
        headers.Accept = 'text/event-stream'
      }
      const response = await this.fetchImpl(this.baseURL + path, {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
        signal: opts?.signal ?? undefined,
      })
      if (!response.ok) {
        const rawBody = await response.text().catch(() => '')
        let parsed: unknown = undefined
        if (rawBody.trim()) {
          try {
            const json = JSON.parse(rawBody)
            parsed = json && typeof json === 'object' && 'error' in json ? (json as { error: unknown }).error : json
          } catch {
            // keep rawBody text
          }
        }
        throw new APIError(response.status, parsed, rawBody, response.headers)
      }
      const ct = (response.headers.get('content-type') ?? '').toLowerCase()
      const data =
        params.stream === true || ct.includes('text/event-stream')
          ? response.body
            ? parseSseJson(response.body, opts?.signal)
            : (async function* () {})()
          : await response.json()
      return { data, response }
    })
  }
}
