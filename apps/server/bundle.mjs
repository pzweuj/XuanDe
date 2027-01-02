import fs from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'

const MIT_LICENSE_TEXT = `MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

function resolvePackageDirFromInput(inputPath) {
  const normalized = inputPath.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('node_modules/')
  if (idx === -1) return null
  const prefix = normalized.slice(0, idx + 'node_modules/'.length)
  const rest = normalized.slice(idx + 'node_modules/'.length)
  const match = rest.match(/^(@[^/]+\/[^/]+|[^/]+)/)
  if (!match) return null
  return path.resolve(prefix + match[1])
}

function collectLegalFiles(pkgDir) {
  const results = []
  const entries = fs.readdirSync(pkgDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (!/^(licen[cs]e|notice|copying|third[_-]?party[_-]?notices)/i.test(entry.name)) continue
    const full = path.join(pkgDir, entry.name)
    if (entry.isFile()) {
      results.push({ rel: entry.name, text: fs.readFileSync(full, 'utf8').trim() })
    } else if (entry.isDirectory()) {
      const stack = [full]
      while (stack.length) {
        const cur = stack.pop()
        for (const sub of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const subPath = path.join(cur, sub.name)
          if (sub.isDirectory()) {
            stack.push(subPath)
          } else if (sub.isFile()) {
            results.push({
              rel: path.relative(pkgDir, subPath).replaceAll('\\', '/'),
              text: fs.readFileSync(subPath, 'utf8').trim(),
            })
          }
        }
      }
    }
  }
  return results
}

function formatAuthor(author) {
  if (!author) return ''
  if (typeof author === 'string') return author.trim()
  const parts = [author.name, author.email ? `<${author.email}>` : '', author.url ? `(${author.url})` : '']
  return parts.filter(Boolean).join(' ').trim()
}

function formatRepo(repo) {
  if (!repo) return ''
  if (typeof repo === 'string') return repo.trim()
  return (repo.url || '').replace(/^git\+/, '').trim()
}

function writeThirdPartyLicenses(metafile) {
  const pkgDirs = new Set()
  for (const input of Object.keys(metafile?.inputs ?? {})) {
    const dir = resolvePackageDirFromInput(input)
    if (dir && fs.existsSync(path.join(dir, 'package.json'))) pkgDirs.add(dir)
  }

  // Also include the Vue runtime packages bundled into dist/web by Vite.
  for (const webPkg of ['vue', '@vue/runtime-dom', '@vue/runtime-core', '@vue/reactivity', '@vue/shared']) {
    const dir = path.resolve('node_modules', webPkg)
    if (fs.existsSync(path.join(dir, 'package.json'))) pkgDirs.add(dir)
  }

  const packages = []
  for (const dir of pkgDirs) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    packages.push({
      name: pkg.name,
      version: pkg.version,
      license: typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license ?? 'UNKNOWN'),
      author: formatAuthor(pkg.author),
      repository: formatRepo(pkg.repository),
      legalFiles: collectLegalFiles(dir),
    })
  }
  packages.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))

  const sections = [
    'THIRD-PARTY SOFTWARE NOTICES AND LICENSES',
    '',
    'This file lists third-party packages bundled into XuanDe build artifacts',
    '(dist/server/main.js and dist/web), together with their licenses',
    'and copyright notices.',
  ]

  let needsMitAppendix = false
  for (const pkg of packages) {
    const lines = [
      '='.repeat(78),
      `${pkg.name}@${pkg.version}`,
      `License: ${pkg.license}`,
    ]
    if (pkg.author) lines.push(`Author: ${pkg.author}`)
    if (pkg.repository) lines.push(`Repository: ${pkg.repository}`)

    const hasMainLicense = pkg.legalFiles.some((f) => /^(licen[cs]e|copying)/i.test(f.rel))
    if (!hasMainLicense && pkg.license === 'MIT') {
      needsMitAppendix = true
      lines.push(
        '',
        `Copyright (c) ${pkg.author || pkg.name}`,
        'Licensed under the MIT License (full text included in the MIT appendix below).',
      )
    }

    for (const file of pkg.legalFiles) {
      lines.push('', `--- ${file.rel} ---`, file.text)
    }

    sections.push('', lines.join('\n'))
  }

  if (needsMitAppendix) {
    sections.push('', '='.repeat(78), 'APPENDIX: STANDARD MIT LICENSE TEXT', '', MIT_LICENSE_TEXT)
  }

  const outPath = path.resolve('dist/THIRD_PARTY_LICENSES.txt')
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, sections.join('\n') + '\n', 'utf8')
}

const rootPkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'))
const bridgeScriptSource = fs.readFileSync(path.resolve('scripts/xuande-bridge.mjs'), 'utf8')

const sharedBuildOptions = {
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  minify: true,
  charset: 'utf8',
  legalComments: 'eof',
  define: {
    __XUANDE_APP_VERSION__: JSON.stringify(rootPkg.version),
    __XUANDE_BRIDGE_SCRIPT__: JSON.stringify(bridgeScriptSource),
  },
  banner: {
    js: "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);",
  },
}

const openaiLitePath = path.resolve('apps/server/openai-lite.ts')
const xuandeSlimPlugin = {
  name: 'xuande-slim',
  setup(build) {
    build.onResolve({ filter: /^openai$/ }, () => ({ path: openaiLitePath }))
    build.onResolve({ filter: /^@fastify\/ajv-compiler$/ }, () => ({
      path: 'ajv-compiler',
      namespace: 'xuande-stub',
    }))
    build.onResolve({ filter: /^@fastify\/fast-json-stringify-compiler$/ }, () => ({
      path: 'fjs-compiler',
      namespace: 'xuande-stub',
    }))
    build.onResolve({ filter: /^light-my-request$/ }, () => ({
      path: 'light-my-request',
      namespace: 'xuande-stub',
    }))
    build.onResolve({ filter: /logger-pino\.js$/ }, () => ({
      path: 'logger-pino',
      namespace: 'xuande-stub',
    }))
    build.onResolve({ filter: /locales[\\/]index\.js$/ }, (args) =>
      /zod/i.test(args.importer) ? { path: 'zod-locales', namespace: 'xuande-stub' } : null,
    )
    build.onLoad({ filter: /.*/, namespace: 'xuande-stub' }, (args) => {
      if (args.path === 'ajv-compiler') {
        return { contents: 'module.exports = () => () => () => true', loader: 'js' }
      }
      if (args.path === 'fjs-compiler') {
        return { contents: 'module.exports = () => () => JSON.stringify', loader: 'js' }
      }
      if (args.path === 'light-my-request') {
        return {
          contents: "module.exports = () => { throw new Error('inject unavailable in production bundle') }",
          loader: 'js',
        }
      }
      if (args.path === 'logger-pino') {
        return {
          contents: "module.exports = { createPinoLogger: () => { throw new Error('pino disabled') }, serializers: {} }",
          loader: 'js',
        }
      }
      return { contents: 'export {}', loader: 'js' }
    })
  },
}

// Full self-contained server bundle for zero-node_modules production runtime.
// (Local browser tests load tsc-emitted dist/server/runtime-pi.js directly.)
const mainResult = await build({
  ...sharedBuildOptions,
  entryPoints: ['apps/server/main.ts'],
  outfile: 'dist/server/main.js',
  metafile: true,
  plugins: [xuandeSlimPlugin],
})

writeThirdPartyLicenses(mainResult.metafile)
