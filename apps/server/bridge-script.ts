import { readFileSync } from 'node:fs'

declare const __XUANDE_BRIDGE_SCRIPT__: string | undefined

function loadBridgeScriptSource(): string {
  if (typeof __XUANDE_BRIDGE_SCRIPT__ === 'string' && __XUANDE_BRIDGE_SCRIPT__) {
    return __XUANDE_BRIDGE_SCRIPT__
  }
  return readFileSync(new URL('../../scripts/xuande-bridge.mjs', import.meta.url), 'utf8')
}

export const BRIDGE_SCRIPT_SOURCE: string = loadBridgeScriptSource()
