import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateCatalog } from '../../catalog/scripts/validate.mjs'
import { normalizeRegistryUrl, waitForInstallPackument } from './release-helpers.mjs'

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const TRANSIENT_NPM_ERROR_PATTERN = /\b(?:ETARGET|E404|E500|E502|E503|E504|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND)\b|No matching version found|socket hang up|fetch failed/i
const NON_RETRYABLE_NPM_ERROR_PATTERN = /\bEINTEGRITY\b/i
const NPM_EXEC_TIMEOUT_MS = 120_000
const SENSITIVE_ENV_KEYS = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_RUNTIME_TOKEN',
  'AUTONOMY_APP_PRIVATE_KEY',
  'AUTONOMY_APP_ID',
])

export function assertSafePackageName(name) {
  const value = String(name ?? '').trim()
  if (!PACKAGE_NAME_PATTERN.test(value)) {
    throw new Error(`Invalid package name: ${name}`)
  }
  return value
}

function assertSafeSemver(version, label) {
  const value = String(version ?? '').trim()
  if (!SEMVER_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: ${version}`)
  }
  return value
}

export function buildCleanNpmEnv(baseEnv, { cacheDir, userConfig, globalConfig }) {
  const cleanEnv = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (upper.startsWith('NPM_CONFIG_')) continue
    if (SENSITIVE_ENV_KEYS.has(upper)) continue
    cleanEnv[key] = value
  }
  cleanEnv.npm_config_cache = cacheDir
  cleanEnv.npm_config_userconfig = userConfig
  cleanEnv.npm_config_globalconfig = globalConfig
  return cleanEnv
}

export function isTransientNpmInstallError(output) {
  const text = String(output ?? '')
  if (NON_RETRYABLE_NPM_ERROR_PATTERN.test(text)) return false
  return TRANSIENT_NPM_ERROR_PATTERN.test(text)
}

function defaultExecNpm(args, env) {
  const res = spawnSync('npm', args, { env, encoding: 'utf8', timeout: NPM_EXEC_TIMEOUT_MS })
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ?? null,
  }
}

/**
 * Execute `npm install` with bounded retries for transient CDN propagation lag
 * (e.g., ETARGET/E404 right after publish while Cloudflare edge caches converge),
 * wiping the isolated cache (and optionally project directory) before each retry.
 */
export async function runNpmInstallWithRetry(args, options) {
  const {
    env,
    cacheDir,
    projectDir,
    resetProjectDir = false,
    maxAttempts = 18,
    delayMs = 20_000,
    execNpm = defaultExecNpm,
    sleepFn = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms)),
  } = options

  let lastSummary = 'npm install failed'
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      await rm(cacheDir, { recursive: true, force: true })
      await mkdir(cacheDir, { recursive: true })
      if (resetProjectDir && projectDir) {
        await rm(projectDir, { recursive: true, force: true })
        await mkdir(projectDir, { recursive: true })
      }
    }

    const result = await execNpm(args, env)
    if (result.status === 0 && !result.error) {
      return { ok: true, attempts: attempt }
    }

    const combined = [
      result.error instanceof Error ? result.error.message : result.error ? String(result.error) : '',
      result.stderr ?? '',
      result.stdout ?? '',
    ].filter(Boolean).join('\n')
    lastSummary = combined.trim().split('\n').slice(-6).join('\n') || `exit code ${result.status}`

    const transient = isTransientNpmInstallError(combined)
    if (!transient || attempt >= maxAttempts) {
      throw new Error(`npm install failed (attempt ${attempt}/${maxAttempts}): ${lastSummary}`)
    }
    process.stderr.write(
      `[verify-npm-install] transient registry propagation error on attempt ${attempt}/${maxAttempts}; retrying in ${delayMs}ms...\n`,
    )
    await sleepFn(delayMs)
  }

  throw new Error(`npm install failed after ${maxAttempts} attempts: ${lastSummary}`)
}

/**
 * Install the published npm package into an empty directory with an isolated cache
 * and empty npm config, verifying manifest, packed files, catalog schema, syntax,
 * and runtime ESM loadability alongside DSH peer modules.
 */
export async function verifyCleanNpmInstall(packageName, version, options = {}) {
  const safePkg = assertSafePackageName(packageName)
  const safeVersion = assertSafeSemver(version, 'version')
  const safeDshVersion = assertSafeSemver(options.dshVersion ?? '0.2.1-rc.5', 'dshVersion')
  const registry = normalizeRegistryUrl(options.registry)

  if (!options.skipPackumentWait) {
    const packument = await waitForInstallPackument(safePkg, safeVersion, {
      registry,
      maxAttempts: options.packumentAttempts ?? 36,
      delayMs: options.packumentDelayMs ?? 10_000,
      fetchImpl: options.fetchImpl,
    })
    console.log(
      `CDN install packument ready for ${safePkg}@${safeVersion} (attempts=${packument.attempts})`,
    )
  }

  const root = await mkdtemp(join(tmpdir(), 'dsh-connector-hub-clean-install-'))
  const cacheDir = join(root, 'npm-cache')
  const projectDir = join(root, 'project')
  const userConfig = join(root, 'user.npmrc')
  const globalConfig = join(root, 'global.npmrc')
  const cleanEnv = buildCleanNpmEnv(process.env, { cacheDir, userConfig, globalConfig })

  try {
    await mkdir(cacheDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
    await writeFile(userConfig, '', 'utf8')
    await writeFile(globalConfig, '', 'utf8')

    await runNpmInstallWithRetry(
      [
        'install',
        '--prefix',
        projectDir,
        `--registry=${registry}`,
        '--prefer-online',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--',
        `${safePkg}@${safeVersion}`,
      ],
      {
        env: cleanEnv,
        cacheDir,
        projectDir,
        resetProjectDir: true,
        maxAttempts: options.installAttempts ?? 18,
        delayMs: options.installDelayMs ?? 20_000,
        execNpm: options.execNpm,
      },
    )

    const nodeModulesDir = resolve(projectDir, 'node_modules')
    const pkgDir = resolve(nodeModulesDir, safePkg)
    if (!pkgDir.startsWith(`${nodeModulesDir}${sep}`)) {
      throw new Error(`Resolved package directory escaped node_modules: ${pkgDir}`)
    }

    const manifest = JSON.parse(await readFile(resolve(pkgDir, 'package.json'), 'utf8'))
    if (manifest.name !== safePkg) {
      throw new Error(`Installed package name mismatch: ${manifest.name} !== ${safePkg}`)
    }
    if (manifest.version !== safeVersion) {
      throw new Error(`Installed package version mismatch: ${manifest.version} !== ${safeVersion}`)
    }

    const requiredFiles = [
      'lib/index.js',
      'lib/client.js',
      'catalog/index.json',
      'cordis.patch.yml',
      'README.md',
      'LICENSE',
    ]
    for (const rel of requiredFiles) {
      if (!existsSync(resolve(pkgDir, rel))) {
        throw new Error(`Published package missing required file: ${rel}`)
      }
    }

    const catalog = JSON.parse(await readFile(resolve(pkgDir, 'catalog/index.json'), 'utf8'))
    const errors = validateCatalog(catalog)
    if (errors.length > 0) {
      throw new Error(`Published catalog invalid: ${errors.join('; ')}`)
    }

    execFileSync('node', ['--check', resolve(pkgDir, 'lib/index.js')], { stdio: 'inherit' })
    execFileSync('node', ['--check', resolve(pkgDir, 'lib/client.js')], { stdio: 'inherit' })

    // Install DSH peer modules in the isolated prefix to verify runtime ESM module loading
    await runNpmInstallWithRetry(
      [
        'install',
        '--prefix',
        projectDir,
        `--registry=${registry}`,
        '--prefer-online',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--',
        `@deepseek-ai/dsh-home-paths@${safeDshVersion}`,
        `@deepseek-ai/dsh-mcp-client@${safeDshVersion}`,
      ],
      {
        env: cleanEnv,
        cacheDir,
        projectDir,
        resetProjectDir: false,
        maxAttempts: options.peerInstallAttempts ?? 3,
        delayMs: options.installDelayMs ?? 10_000,
        execNpm: options.execNpm,
      },
    )

    const hostMod = await import(pathToFileURL(resolve(pkgDir, 'lib/index.js')).href)
    if (typeof hostMod.apply !== 'function') {
      throw new Error('Published host module does not export apply()')
    }

    return {
      ok: true,
      packageName: safePkg,
      version: manifest.version,
      catalogRevision: catalog.revision,
      connectorCount: catalog.connectors.length,
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const flag = name => {
    const idx = args.indexOf(name)
    return idx === -1 ? undefined : args[idx + 1]
  }
  const version = flag('--version')
  if (!version) {
    console.error('Usage: verify-npm-install.mjs --version <semver> [--package dsh-connector-hub]')
    process.exitCode = 1
  } else {
    const res = await verifyCleanNpmInstall(flag('--package') ?? 'dsh-connector-hub', version, {
      registry: flag('--registry'),
      dshVersion: flag('--dsh-version'),
    })
    console.log(
      `Clean npm install verified: ${res.packageName}@${res.version} ` +
      `(catalog ${res.catalogRevision}, ${res.connectorCount} connectors)`,
    )
  }
}
