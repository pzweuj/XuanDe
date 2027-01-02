import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentTool } from './runtime-pi.js'
import { wordCount } from './storage.js'

const SANDBOX_PREFIX = 'xuande-org-'
const MAX_OUTPUT_BYTES = 24 * 1024
const MAX_PLAN_BYTES = 12 * 1024 * 1024

let cachedPython: string | null | undefined

export function isSandboxPythonEnabled(): boolean {
  return process.env.XUANDE_SANDBOX_PYTHON !== 'false'
}

export function findPythonBinary(): string | null {
  if (!isSandboxPythonEnabled()) return null
  if (cachedPython !== undefined) return cachedPython
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
  for (const cmd of candidates) {
    try {
      const res = spawnSync(cmd, ['--version'], { timeout: 3000, stdio: 'ignore' })
      if (res.status === 0) {
        cachedPython = cmd
        return cmd
      }
    } catch {
      // try next candidate
    }
  }
  cachedPython = null
  return null
}

export function cleanupStaleOrganizerSandboxes(maxAgeMs = 3600_000) {
  try {
    const base = tmpdir()
    const cutoff = Date.now() - maxAgeMs
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(SANDBOX_PREFIX)) continue
      const full = join(base, entry.name)
      try {
        if (statSync(full).mtimeMs < cutoff) {
          rmSync(full, { recursive: true, force: true })
        }
      } catch {
        // ignore concurrent cleanup errors
      }
    }
  } catch {
    // ignore tmpdir scan errors
  }
}

export interface SandboxManifestItem {
  name: string
  path: string
  chars: number
  lines: number
  wordCount: number
}

export interface PlanValidationSummary {
  valid: boolean
  error?: string
  volumes?: number
  chapters?: number
  chaptersWithOutline?: number
  avgOutlineChars?: number
  manuscripts?: number
  characters?: number
  lore?: number
  notesKeys?: string[]
}

export interface OrganizerSandbox {
  workDir: string
  pythonAvailable: boolean
  manifest: SandboxManifestItem[]
  tools: AgentTool<any>[]
  readPlanRaw: () => string | null
  cleanup: () => void
}

function sanitizeRelPath(rawName: string, used: Set<string>, index: number): string {
  const parts = rawName
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) =>
      seg
        .replace(/[<>:"|?*\x00-\x1f]/g, '_')
        .replace(/^\.+$/, '')
        .trim(),
    )
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')

  const baseRel = parts.length ? parts.join('/') : `file_${index + 1}.txt`
  if (!used.has(baseRel)) {
    used.add(baseRel)
    return baseRel
  }
  const dot = baseRel.lastIndexOf('.')
  const stem = dot > baseRel.lastIndexOf('/') ? baseRel.slice(0, dot) : baseRel
  const ext = dot > baseRel.lastIndexOf('/') ? baseRel.slice(dot) : ''
  let n = 2
  while (used.has(`${stem}_${n}${ext}`)) n++
  const unique = `${stem}_${n}${ext}`
  used.add(unique)
  return unique
}

function textResult(data: unknown) {
  return {
    content: [
      { type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data) },
    ],
    details: data,
  }
}

export function createOrganizerSandbox(
  files: { name: string; content: string }[],
  existingBook: unknown,
  signal: AbortSignal,
  validatePlanRaw: (raw: string) => PlanValidationSummary,
): OrganizerSandbox {
  const pythonBin = findPythonBinary()
  const workDir = mkdtempSync(join(tmpdir(), SANDBOX_PREFIX))
  const realWorkDir = realpathSync(workDir)
  const inboxDir = join(workDir, 'inbox')
  mkdirSync(inboxDir, { recursive: true })

  const usedPaths = new Set<string>()
  const manifest: SandboxManifestItem[] = []
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const rel = sanitizeRelPath(f.name, usedPaths, i)
    const dest = join(inboxDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, f.content, 'utf8')
    manifest.push({
      name: f.name,
      path: 'inbox/' + rel,
      chars: f.content.length,
      lines: f.content ? f.content.split(/\r?\n/).length : 0,
      wordCount: wordCount(f.content),
    })
  }
  writeFileSync(join(workDir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
  writeFileSync(join(workDir, 'existing_book.json'), JSON.stringify(existingBook), 'utf8')

  const children = new Set<ChildProcess>()
  let stepCounter = 0
  let cleaned = false

  const resolveInside = (relPath: string): string => {
    const clean = String(relPath ?? '').trim()
    if (!clean) throw new Error('路径不能为空')
    const full = resolve(workDir, clean)
    const rel = relative(workDir, full)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('禁止访问临时沙箱目录之外的路径')
    }
    if (existsSync(full)) {
      const realFull = realpathSync(full)
      const realRel = relative(realWorkDir, realFull)
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
        throw new Error('禁止通过符号链接访问临时沙箱目录之外的路径')
      }
    }
    return full
  }

  const readPlanRaw = (): string | null => {
    const planPath = join(workDir, 'plan.json')
    if (!existsSync(planPath)) return null
    const realPlan = realpathSync(planPath)
    const realRel = relative(realWorkDir, realPlan)
    if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error('禁止通过符号链接读取沙箱目录之外的 plan.json')
    }
    const st = statSync(realPlan)
    if (!st.isFile() || st.size === 0) return null
    if (st.size > MAX_PLAN_BYTES) {
      throw new Error(`plan.json 体积超过上限（${Math.round(st.size / 1024 / 1024)} MB）`)
    }
    return readFileSync(realPlan, 'utf8')
  }

  const killProcessTree = (child: ChildProcess) => {
    try {
      if (process.platform === 'win32') {
        if (child.pid) {
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            timeout: 3000,
          })
        } else {
          child.kill('SIGKILL')
        }
      } else if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      } else {
        child.kill('SIGKILL')
      }
    } catch {
      // already exited
    }
  }

  const killAllChildren = () => {
    for (const child of children) {
      killProcessTree(child)
    }
    children.clear()
  }

  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    killAllChildren()
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }

  const readInboxFileTool: AgentTool<any> = {
    name: 'read_inbox_file',
    label: '读取沙箱文件',
    description:
      '按行号范围读取临时沙箱中的完整文件（如 manifest.json、existing_book.json 或 inbox/ 下的完整大纲、设定、草稿文件），用于先查看格式结构，再决定是否用 Python 批量无损解析。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '沙箱内相对路径，例如 "manifest.json" 或 "inbox/全书大纲.md"',
        },
        startLine: {
          type: 'number',
          description: '起始行号（从 1 开始，默认 1）',
        },
        lineCount: {
          type: 'number',
          description: '读取行数（默认 120，最大 300）',
        },
      },
      required: ['path'],
    },
    execute: async (_id, params: { path: string; startLine?: number; lineCount?: number }) => {
      const full = resolveInside(params.path)
      if (!existsSync(full)) return textResult({ error: `文件不存在：${params.path}` })
      const raw = readFileSync(full, 'utf8')
      const lines = raw.split(/\r?\n/)
      const start = Math.max(1, Math.min(lines.length || 1, Math.floor(Number(params.startLine || 1))))
      const count = Math.max(1, Math.min(300, Math.floor(Number(params.lineCount || 120))))
      const slice = lines.slice(start - 1, start - 1 + count)
      let joined = slice.join('\n')
      let truncated = false
      if (joined.length > MAX_OUTPUT_BYTES) {
        joined = joined.slice(0, MAX_OUTPUT_BYTES)
        truncated = true
      }
      return textResult({
        path: params.path,
        totalLines: lines.length,
        totalChars: raw.length,
        startLine: start,
        endLine: start + slice.length - 1,
        truncated,
        content: joined,
      })
    },
  }

  const runPythonTool: AgentTool<any> = {
    name: 'run_python',
    label: '沙箱执行 Python',
    description:
      '在当前任务专属的临时隔离工作目录中执行 Python 3 脚本（标准库齐全：re, json, pathlib, difflib 等）。工作目录内已有 manifest.json、existing_book.json 和 inbox/ 下的全部完整原始文件。处理长篇大纲（如几十上百章完整小纲）、人物表或大批量文件时，请用 Python 脚本逐字无损解析并直接写入 plan.json，任务结束后沙箱会自动彻底销毁。',
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: '要执行的完整 Python 3 脚本代码（UTF-8）',
        },
        timeoutSec: {
          type: 'number',
          description: '脚本超时秒数（默认 30，最大 60）',
        },
      },
      required: ['code'],
    },
    execute: async (_id, params: { code: string; timeoutSec?: number }) => {
      if (!pythonBin) {
        return textResult({ error: '当前运行环境未安装 Python 3，请直接输出 JSON' })
      }
      signal.throwIfAborted()
      const code = String(params.code ?? '')
      if (!code.trim()) return textResult({ error: 'Python 代码不能为空' })
      const timeoutMs = Math.max(3, Math.min(60, Math.round(Number(params.timeoutSec || 30)))) * 1000
      const scriptName = `_step_${++stepCounter}.py`
      const preludeLines = [
        'def _xd_init():',
        '    import os as _xd_os, sys as _xd_sys',
        '    _xd_nc = _xd_os.path.normcase',
        '    _xd_work = _xd_nc(_xd_os.path.realpath(_xd_os.getcwd()))',
        '    _xd_read_roots = {_xd_work}',
        '    for _p in [_xd_sys.prefix, _xd_sys.base_prefix, _xd_sys.exec_prefix, _xd_sys.base_exec_prefix, _xd_os.path.dirname(_xd_sys.executable), _xd_os.path.dirname(_xd_os.__file__), *_xd_sys.path]:',
        '        if isinstance(_p, str) and _p:',
        '            try:',
        '                _rp = _xd_nc(_xd_os.path.realpath(_p))',
        '                if _rp and _rp not in ("/", "\\\\") and not (_xd_os.name == "nt" and len(_rp) <= 3):',
        '                    _xd_read_roots.add(_rp)',
        '            except Exception:',
        '                pass',
        '    def _xd_under(p, root):',
        '        try:',
        '            return p == root or p.startswith(root + _xd_os.sep)',
        '        except Exception:',
        '            return False',
        '    def _xd_norm(raw):',
        '        if isinstance(raw, bytes):',
        '            raw = raw.decode("utf-8", "surrogateescape")',
        '        if not isinstance(raw, str) or not raw:',
        '            return ""',
        '        return _xd_nc(_xd_os.path.realpath(_xd_os.path.abspath(raw)))',
        '    def _xd_check_read(raw):',
        '        if isinstance(raw, int):',
        '            return',
        '        p = _xd_norm(raw)',
        '        if p in (_xd_nc("/dev/null"), _xd_nc("nul")):',
        '            return',
        '        if not any(_xd_under(p, r) for r in _xd_read_roots):',
        '            raise PermissionError("Sandbox policy denied read: " + str(raw))',
        '    def _xd_check_work(raw):',
        '        if isinstance(raw, int):',
        '            raise PermissionError("Sandbox policy denied fd op")',
        '        p = _xd_norm(raw)',
        '        if not _xd_under(p, _xd_work):',
        '            raise PermissionError("Sandbox policy denied write: " + str(raw))',
        '    _xd_blocked = ("ctypes.", "subprocess.", "os.system", "os.spawn", "os.exec", "os.fork", "os.posix_spawn", "os.setsid", "os.symlink", "os.link", "socket.__new__", "socket.connect", "socket.bind", "socket.getaddrinfo", "socket.sendto", "socket.sendmsg", "urllib.Request", "http.client.", "ftplib.", "smtplib.", "webbrowser.open")',
        '    _xd_work_events = ("os.remove", "os.unlink", "os.rmdir", "os.mkdir", "os.chmod", "os.chown", "os.truncate", "os.chdir", "shutil.rmtree")',
        '    _xd_pair_events = ("os.rename", "os.replace", "shutil.move", "shutil.copyfile")',
        '    _xd_wflags = _xd_os.O_WRONLY | _xd_os.O_RDWR | _xd_os.O_APPEND | _xd_os.O_CREAT | _xd_os.O_TRUNC',
        '    def _xd_hook(event, args):',
        '        for _b in _xd_blocked:',
        '            if event == _b or (_b.endswith(".") and event.startswith(_b)):',
        '                raise PermissionError("Sandbox policy denied: " + event)',
        '        if event == "open" and len(args) >= 3:',
        '            path, mode, flags = args[0], args[1], args[2]',
        '            if isinstance(path, int):',
        '                return',
        '            is_write = (isinstance(mode, str) and any(c in mode for c in "wax+")) or (isinstance(flags, int) and bool(flags & _xd_wflags))',
        '            if is_write:',
        '                _xd_check_work(path)',
        '            else:',
        '                _xd_check_read(path)',
        '        elif event in ("os.listdir", "os.scandir") and args:',
        '            _xd_check_read(args[0] if args[0] is not None else ".")',
        '        elif event in _xd_work_events and args:',
        '            _xd_check_work(args[0])',
        '        elif event in _xd_pair_events and len(args) >= 2:',
        '            _xd_check_work(args[0])',
        '            _xd_check_work(args[1])',
      ]
      if (process.platform === 'linux') {
        preludeLines.push(
          '    try:',
          '        import resource as _r',
          '        _r.setrlimit(_r.RLIMIT_AS, (256 * 1024 * 1024, 256 * 1024 * 1024))',
          '        _r.setrlimit(_r.RLIMIT_FSIZE, (32 * 1024 * 1024, 32 * 1024 * 1024))',
          '        _r.setrlimit(_r.RLIMIT_NOFILE, (64, 64))',
          '        _r.setrlimit(_r.RLIMIT_CPU, (60, 60))',
          '    except Exception:',
          '        pass',
        )
      }
      preludeLines.push('    _xd_sys.addaudithook(_xd_hook)', '_xd_init()', 'del _xd_init', '')
      const prelude = preludeLines.join('\n')
      writeFileSync(join(workDir, scriptName), prelude + code, 'utf8')

      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: workDir,
        TMPDIR: workDir,
        TEMP: workDir,
        TMP: workDir,
        PYTHONUTF8: '1',
        PYTHONDONTWRITEBYTECODE: '1',
      }
      if (process.platform === 'win32' && process.env.SystemRoot) {
        env.SystemRoot = process.env.SystemRoot
      }

      const runRes = await new Promise<{
        exitCode: number | null
        timedOut: boolean
        stdout: string
        stderr: string
        stdoutTruncated: boolean
        stderrTruncated: boolean
      }>((resolveRun, rejectRun) => {
        const child = spawn(pythonBin, ['-I', '-X', 'utf8', scriptName], {
          cwd: workDir,
          env,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        children.add(child)

        let stdout = ''
        let stderr = ''
        let stdoutBytes = 0
        let stderrBytes = 0
        let stdoutTruncated = false
        let stderrTruncated = false
        let timedOut = false

        const onAbort = () => {
          killProcessTree(child)
        }
        signal.addEventListener('abort', onAbort, { once: true })

        const timer = setTimeout(() => {
          timedOut = true
          killProcessTree(child)
        }, timeoutMs)

        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdoutBytes >= MAX_OUTPUT_BYTES) {
            stdoutTruncated = true
            return
          }
          const remain = MAX_OUTPUT_BYTES - stdoutBytes
          stdout += chunk.subarray(0, remain).toString('utf8')
          stdoutBytes += Math.min(chunk.length, remain)
          if (chunk.length > remain) stdoutTruncated = true
        })

        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderrBytes >= MAX_OUTPUT_BYTES) {
            stderrTruncated = true
            return
          }
          const remain = MAX_OUTPUT_BYTES - stderrBytes
          stderr += chunk.subarray(0, remain).toString('utf8')
          stderrBytes += Math.min(chunk.length, remain)
          if (chunk.length > remain) stderrTruncated = true
        })

        child.on('error', (err) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          children.delete(child)
          rejectRun(err)
        })

        child.on('close', (codeVal) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          children.delete(child)
          resolveRun({
            exitCode: codeVal,
            timedOut,
            stdout,
            stderr,
            stdoutTruncated,
            stderrTruncated,
          })
        })
      })

      let planValidation: PlanValidationSummary | undefined
      try {
        const rawPlan = readPlanRaw()
        if (rawPlan !== null) {
          planValidation = validatePlanRaw(rawPlan)
        }
      } catch (e) {
        planValidation = { valid: false, error: e instanceof Error ? e.message : String(e) }
      }

      return textResult({
        exitCode: runRes.exitCode,
        timedOut: runRes.timedOut,
        stdout: runRes.stdout,
        stderr: runRes.stderr,
        ...(runRes.stdoutTruncated ? { stdoutTruncated: true } : {}),
        ...(runRes.stderrTruncated ? { stderrTruncated: true } : {}),
        planJsonExists: planValidation !== undefined,
        ...(planValidation ? { planValidation } : {}),
      })
    },
  }

  const tools = pythonBin ? [readInboxFileTool, runPythonTool] : [readInboxFileTool]

  return {
    workDir,
    pythonAvailable: Boolean(pythonBin),
    manifest,
    tools,
    readPlanRaw,
    cleanup,
  }
}
