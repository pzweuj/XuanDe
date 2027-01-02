import { setDefaultResultOrder } from 'node:dns'
import { readFileSync } from 'node:fs'
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { resolve } from 'node:path'

// Prefer IPv4 and give dual-stack connections enough room in Docker/WSL networks
// where IPv6 routes are often unavailable and otherwise trigger AggregateError (ETIMEDOUT).
try {
  setDefaultResultOrder('ipv4first')
  setDefaultAutoSelectFamilyAttemptTimeout(3000)
} catch {
  // ignore on runtimes that do not support these helpers
}

// Both the source-mode dev server and the production entry use this process.
// Some SDK defaults (e.g. cache retention and custom HTTP headers) read env
// even when a model and endpoint are supplied. Clear only our process copy.
for (const name of Object.keys(process.env)) {
  if (/^(PI_|OPENAI_)/i.test(name)) delete process.env[name]
}
const { buildApp } = await import('./app.js')

const password = process.env.XUANDE_PASSWORD_FILE
  ? readFileSync(process.env.XUANDE_PASSWORD_FILE, 'utf8').trimEnd()
  : process.env.XUANDE_PASSWORD
const { app } = await buildApp(resolve(process.env.DATA_DIR ?? 'data'), password)
delete process.env.XUANDE_PASSWORD
const address = await app.listen({
  host: process.env.HOST ?? '0.0.0.0',
  port: Number(process.env.PORT ?? 3000),
})
console.log('XuanDe listening at ' + address)
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () => {
    void app.close()
  })
