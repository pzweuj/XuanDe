#!/usr/bin/env node
/**
 * XuanDe Local Model Bridge (zero dependencies, requires Node.js >= 22)
 *
 * Connects your local machine outbound to a XuanDe server over WebSocket (/api/mcp/bridge)
 * using an MCP Key so XuanDe can invoke local CLIs (Claude Code / Codex / custom) or
 * local OpenAI-compatible gateways (Ollama / Strata / vLLM / Basalt) as native XuanDe models
 * without keeping a browser tab open.
 *
 * Usage:
 *   node xuande-bridge.mjs --url http://127.0.0.1:3000 --key xd_mcp_xxx --mode claude --worker default
 *   node xuande-bridge.mjs --url http://127.0.0.1:3000 --key xd_mcp_xxx --mode codex --worker codex
 *   node xuande-bridge.mjs --url http://127.0.0.1:3000 --key xd_mcp_xxx --mode openai --upstream http://127.0.0.1:11434/v1
 */
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const eq = a.indexOf('=')
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1)
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[++i]
    } else {
      out[a.slice(2)] = 'true'
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help || args.h) {
  console.log(`XuanDe Local Bridge

Options:
  --url <url>             XuanDe server URL (e.g. http://127.0.0.1:3000)
  --key <key>             XuanDe MCP Key (or env XUANDE_MCP_KEY)
  --mode <mode>           claude | codex | openai | custom (default: claude)
  --worker <name>         Worker identifier matching bridge://<name> (default: default)
  --model <model>         Optional default CLI model override
  --upstream <url>        For --mode openai: override local OpenAI API base URL
  --upstream-key <key>    For --mode openai: optional Bearer key for local upstream
  --cmd <command>         For --mode custom: shell command reading JSON task on stdin
  --cwd <dir>             Working directory for CLI subprocesses (default: OS tmpdir)
  --max-concurrency <n>   Max concurrent tasks executed by this bridge (default: 4)
  --allow-tools           For --mode claude: keep Claude Code default tools enabled
`)
  process.exit(0)
}

const serverUrl = (args.url || process.env.XUANDE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '')
const mcpKey = args.key || process.env.XUANDE_MCP_KEY || ''
const mode = (args.mode || process.env.XUANDE_BRIDGE_MODE || 'claude').toLowerCase()
const workerId = (args.worker || process.env.XUANDE_BRIDGE_WORKER || 'default').toLowerCase()
const defaultModel = args.model || process.env.XUANDE_BRIDGE_MODEL || ''
const upstreamOverride = (args.upstream || process.env.XUANDE_BRIDGE_UPSTREAM || '').replace(/\/+$/, '')
const upstreamKey = args['upstream-key'] || process.env.XUANDE_BRIDGE_UPSTREAM_KEY || ''
const customCmd = args.cmd || process.env.XUANDE_BRIDGE_CMD || ''
const workDir = args.cwd || tmpdir()
const maxConcurrency = Math.max(1, Math.min(32, Number(args['max-concurrency'] || process.env.XUANDE_BRIDGE_CONCURRENCY || 4) || 4))
const allowTools = args['allow-tools'] === 'true'

if (!mcpKey) {
  console.error('[xuande-bridge] Missing --key (or XUANDE_MCP_KEY). Generate one in XuanDe Settings -> MCP.')
  process.exit(1)
}
if (!['claude', 'codex', 'openai', 'custom'].includes(mode)) {
  console.error('[xuande-bridge] Invalid --mode. Expected: claude | codex | openai | custom')
  process.exit(1)
}
if (typeof WebSocket !== 'function') {
  console.error('[xuande-bridge] Global WebSocket is unavailable. Please upgrade to Node.js >= 22.')
  process.exit(1)
}

function buildWsUrl() {
  const u = new URL('/api/mcp/bridge', serverUrl + '/')
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  // Authenticate via the first `hello` frame instead of URL query string so keys never leak into proxy access logs.
  return u.toString()
}

function composeConversationPrompt(task, includeSystem) {
  const parts = []
  if (includeSystem && task.system) {
    parts.push('=== SYSTEM INSTRUCTIONS ===\n' + task.system)
  }
  if (Array.isArray(task.messages) && task.messages.length > 1) {
    parts.push(
      task.messages
        .map((m) =>
          m.role === 'tool'
            ? `[Tool Result: ${m.toolName || 'tool'}]\n${m.content}`
            : `[${m.role.toUpperCase()}]\n${m.content}`,
        )
        .join('\n\n'),
    )
  } else {
    parts.push(task.prompt || '')
  }
  return parts.join('\n\n')
}

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:@/-]{1,128}$/

function effectiveModel(taskModel) {
  const m = (taskModel || '').trim()
  if (m && !['default', 'auto', 'claude', 'codex', 'local'].includes(m.toLowerCase())) {
    if (SAFE_MODEL_RE.test(m)) return m
    console.warn(`[xuande-bridge] Ignoring unsafe model name: ${m.slice(0, 64)}`)
  }
  return defaultModel && SAFE_MODEL_RE.test(defaultModel) ? defaultModel : ''
}

function buildChildEnv() {
  const env = { ...process.env }
  delete env.XUANDE_MCP_KEY
  delete env.XUANDE_BRIDGE_UPSTREAM_KEY
  return env
}

function isLoopbackUrl(raw) {
  try {
    const h = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return h === 'localhost' || h === '127.0.0.1' || h === '::1'
  } catch {
    return false
  }
}

function spawnShellSafe(bin, cliArgs, cwd) {
  const isWin = process.platform === 'win32'
  return spawn(bin, cliArgs, {
    cwd,
    shell: isWin,
    detached: !isWin,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildChildEnv(),
  })
}

function killChildTree(child) {
  try {
    if (process.platform === 'win32') {
      if (child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 3000 })
      } else {
        child.kill('SIGKILL')
      }
    } else if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
    } else {
      child.kill('SIGTERM')
    }
  } catch {}
}

async function runClaudeTask(ws, task, signal) {
  const send = (frame) => {
    if (!signal.aborted && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: task.id, ...frame }))
    }
  }
  const model = effectiveModel(task.model)
  const cliArgs = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence']
  if (!allowTools) cliArgs.push('--tools', '')
  if (model) cliArgs.push('--model', model)
  // On Windows, avoid passing multi-line/untrusted system prompts through cmd.exe CLI args
  // (prevents command injection & 8191-char command-line truncation); pass via stdin instead.
  const passSystemInStdin = process.platform === 'win32'
  if (task.system && !passSystemInStdin) cliArgs.push('--system-prompt', task.system)

  const prompt = composeConversationPrompt(task, passSystemInStdin)
  const child = spawnShellSafe('claude', cliArgs, workDir)
  const onAbort = () => killChildTree(child)
  signal.addEventListener('abort', onAbort, { once: true })

  let buffer = ''
  let finalText = ''
  let streamedAny = false
  let stderr = ''

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      try {
        const evt = JSON.parse(line)
        if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta' && evt.delta.text) {
          streamedAny = true
          finalText += evt.delta.text
          send({ type: 'delta', text: evt.delta.text })
        } else if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
          const text = evt.message.content
            .filter((b) => b?.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('')
          if (text && !streamedAny) {
            streamedAny = true
            finalText = text
            send({ type: 'delta', text })
          }
        } else if (evt.type === 'result' && typeof evt.result === 'string' && evt.result) {
          if (!finalText) finalText = evt.result
        }
      } catch {
        // Non-JSON plain output fallback
        streamedAny = true
        finalText += line + '\n'
        send({ type: 'delta', text: line + '\n' })
      }
    }
  })
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000)
  })
  child.stdin.end(prompt)

  await new Promise((resolve) => {
    child.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      send({ type: 'error', message: '无法启动本机 claude CLI：' + err.message })
      resolve()
    })
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) return resolve()
      if (buffer.trim() && !finalText) finalText = buffer.trim()
      if (code !== 0 && !finalText.trim()) {
        send({ type: 'error', message: `claude CLI 退出码 ${code}：${stderr.trim() || '未知错误'}` })
      } else {
        send({ type: 'done', text: finalText })
      }
      resolve()
    })
  })
}

async function runCodexTask(ws, task, signal) {
  const send = (frame) => {
    if (!signal.aborted && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: task.id, ...frame }))
    }
  }
  const model = effectiveModel(task.model)
  const cliArgs = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '-']
  if (model) cliArgs.splice(1, 0, '-m', model)

  const prompt = composeConversationPrompt(task, true)
  const child = spawnShellSafe('codex', cliArgs, workDir)
  const onAbort = () => killChildTree(child)
  signal.addEventListener('abort', onAbort, { once: true })

  let buffer = ''
  let finalText = ''
  let stderr = ''

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      try {
        const evt = JSON.parse(line)
        if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && typeof evt.item.text === 'string') {
          finalText = evt.item.text
          send({ type: 'delta', text: evt.item.text })
        } else if (evt.type === 'message.delta' && typeof evt.delta === 'string') {
          finalText += evt.delta
          send({ type: 'delta', text: evt.delta })
        } else if (typeof evt.text === 'string' && evt.role === 'assistant') {
          finalText += evt.text
          send({ type: 'delta', text: evt.text })
        }
      } catch {
        // ignore non-json telemetry lines
      }
    }
  })
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000)
  })
  child.stdin.end(prompt)

  await new Promise((resolve) => {
    child.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      send({ type: 'error', message: '无法启动本机 codex CLI：' + err.message })
      resolve()
    })
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) return resolve()
      if (code !== 0 && !finalText.trim()) {
        send({ type: 'error', message: `codex CLI 退出码 ${code}：${stderr.trim() || '未知错误'}` })
      } else {
        send({ type: 'done', text: finalText })
      }
      resolve()
    })
  })
}

async function runCustomTask(ws, task, signal) {
  const send = (frame) => {
    if (!signal.aborted && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: task.id, ...frame }))
    }
  }
  if (!customCmd) {
    send({ type: 'error', message: 'custom 模式缺少 --cmd 参数' })
    return
  }
  const child = spawn(customCmd, {
    cwd: workDir,
    shell: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildChildEnv(),
  })
  const onAbort = () => killChildTree(child)
  signal.addEventListener('abort', onAbort, { once: true })

  let out = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8')
    out += text
    send({ type: 'delta', text })
  })
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000)
  })
  child.stdin.end(JSON.stringify(task))

  await new Promise((resolve) => {
    child.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      send({ type: 'error', message: '无法执行自定义命令：' + err.message })
      resolve()
    })
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) return resolve()
      if (code !== 0 && !out.trim()) {
        send({ type: 'error', message: `自定义命令退出码 ${code}：${stderr.trim() || '未知错误'}` })
      } else {
        send({ type: 'done', text: out })
      }
      resolve()
    })
  })
}

async function forwardHttp(ws, task, signal) {
  const send = (frame) => {
    if (!signal.aborted && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: task.id, ...frame }))
    }
  }
  try {
    const base = (upstreamOverride || task.url || '').replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(base)) {
      send({ type: 'error', message: 'openai 桥接模式需要指定本地 HTTP(S) --upstream 或在网关填写本地 API 地址' })
      return
    }
    const path = task.protocol === 'chat' ? '/chat/completions' : '/responses'
    const sendUpstreamKey = Boolean(upstreamKey) && (Boolean(upstreamOverride) || isLoopbackUrl(base))
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sendUpstreamKey ? { Authorization: 'Bearer ' + upstreamKey } : {}),
      },
      body: task.body,
      signal,
    })
    send({ type: 'start', status: res.status })
    if (!res.ok) {
      const errText = await res.text()
      send({ type: 'chunk', text: (upstreamKey ? errText.replaceAll(upstreamKey, '***') : errText).slice(0, 16384) })
    } else if (res.body) {
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) send({ type: 'chunk', text: value })
      }
    }
    send({ type: 'end' })
  } catch (err) {
    if (signal.aborted) return
    send({ type: 'error', message: '本地桥接请求失败：' + (err instanceof Error ? err.message : String(err)) })
  }
}

let backoffMs = 1000
let stopping = false
let activeSocket = null

function connect() {
  if (stopping) return
  const wsUrl = buildWsUrl()
  const activeTasks = new Map()
  const ws = new WebSocket(wsUrl)
  activeSocket = ws

  ws.addEventListener('open', () => {
    backoffMs = 1000
    ws.send(
      JSON.stringify({
        type: 'hello',
        key: mcpKey,
        workerId,
        mode,
        label: `${mode} (${workerId})`,
        models: defaultModel ? [defaultModel] : [],
      }),
    )
    console.log(`[xuande-bridge] Connected to ${serverUrl} as worker="${workerId}" mode="${mode}"`)
  })

  ws.addEventListener('message', (event) => {
    let frame
    try {
      frame = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (frame.type === 'ready') {
      console.log(`[xuande-bridge] Ready (session ${frame.id})`)
      return
    }
    if (frame.type === 'cancel') {
      activeTasks.get(frame.id)?.abort()
      return
    }
    if (frame.type === 'http_request') {
      if (activeTasks.size >= maxConcurrency) {
        ws.send(JSON.stringify({ id: frame.id, type: 'error', message: `本地桥接并发已达上限（${maxConcurrency}），请稍后重试` }))
        return
      }
      const ac = new AbortController()
      const timeoutMs = Math.max(30, Math.min(3600, Number(frame.timeoutSec || 1200))) * 1000
      const timer = setTimeout(() => ac.abort(new Error('本地桥接任务超时')), timeoutMs)
      activeTasks.set(frame.id, ac)
      void forwardHttp(ws, frame, ac.signal).finally(() => {
        clearTimeout(timer)
        activeTasks.delete(frame.id)
      })
      return
    }
    if (frame.type === 'agent_task') {
      if (activeTasks.size >= maxConcurrency) {
        ws.send(JSON.stringify({ id: frame.id, type: 'error', message: `本地桥接并发已达上限（${maxConcurrency}），请稍后重试` }))
        return
      }
      const ac = new AbortController()
      const timeoutMs = Math.max(30, Math.min(3600, Number(frame.timeoutSec || 1200))) * 1000
      const timer = setTimeout(() => ac.abort(new Error('本地桥接任务超时')), timeoutMs)
      activeTasks.set(frame.id, ac)
      const runner =
        mode === 'claude'
          ? runClaudeTask
          : mode === 'codex'
            ? runCodexTask
            : mode === 'custom'
              ? runCustomTask
              : async () => {
                  ws.send(JSON.stringify({ id: frame.id, type: 'error', message: '当前桥接运行在 openai 模式，不支持 CLI 任务；请将网关地址设为本地 HTTP(S) URL 或以 --mode claude/codex 启动桥接' }))
                }
      void runner(ws, frame, ac.signal).finally(() => {
        clearTimeout(timer)
        activeTasks.delete(frame.id)
      })
    }
  })

  ws.addEventListener('close', (ev) => {
    for (const ac of activeTasks.values()) ac.abort()
    activeTasks.clear()
    if (stopping) return
    console.warn(`[xuande-bridge] Disconnected (code=${ev.code} ${ev.reason || ''}). Reconnecting in ${Math.round(backoffMs / 1000)}s...`)
    setTimeout(connect, backoffMs)
    backoffMs = Math.min(10000, backoffMs * 2)
  })

  ws.addEventListener('error', (err) => {
    console.error('[xuande-bridge] WebSocket error:', err?.message || 'connection error')
  })
}

process.on('SIGINT', () => {
  stopping = true
  try { activeSocket?.close() } catch {}
  process.exit(0)
})
process.on('SIGTERM', () => {
  stopping = true
  try { activeSocket?.close() } catch {}
  process.exit(0)
})

connect()
