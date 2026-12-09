import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from './dsh-process'

const root = fileURLToPath(new URL('../..', import.meta.url))
const packageDir = resolve(root, 'packages/connector-hub')

/** Build packages/connector-hub once before parallel test workers start. */
export async function setup(): Promise<void> {
  await run(process.execPath, ['build.mjs'], {
    cwd: packageDir,
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 30_000,
  })
}
