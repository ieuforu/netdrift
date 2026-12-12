import { existsSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z0-9]+$/i.test(specifier)) {
    const candidatePath = fileURLToPath(new URL(`${specifier}.ts`, context.parentURL))
    if (existsSync(candidatePath)) {
      return nextResolve(pathToFileURL(candidatePath).href, context)
    }
  }
  return nextResolve(specifier, context)
}

if (process.env.NETDRIFT_TS_HOOK_ACTIVE !== '1') {
  process.env.NETDRIFT_TS_HOOK_ACTIVE = '1'
  register(import.meta.url)
}
