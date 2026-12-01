import { build } from 'esbuild'

// Pi ships a multi-provider catalog. Bundle the actual Agent and the two wire
// adapters so the runtime image does not need the entire development install.
await build({
  entryPoints: ['apps/server/runtime-pi.ts'],
  outfile: 'dist/server/runtime-pi.js',
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  legalComments: 'eof',
  banner: { js: "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);" },
})

