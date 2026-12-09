import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateCatalog } from '../../catalog/scripts/validate.mjs'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'

/**
 * Install the published npm package into an empty directory with an isolated cache
 * and empty npm config, verifying manifest, packed files, catalog schema, syntax,
 * and runtime ESM loadability alongside DSH peer modules.
 */
export async function verifyCleanNpmInstall(packageName, version, options = {}) {
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
  const dshVersion = options.dshVersion ?? '0.2.1-rc.5'
  const root = await mkdtemp(join(tmpdir(), 'dsh-connector-hub-clean-install-'))
  const cacheDir = join(root, 'npm-cache')
  const projectDir = join(root, 'project')
  const userConfig = join(root, 'user.npmrc')
  const globalConfig = join(root, 'global.npmrc')
  const cleanEnv = {
    ...process.env,
    npm_config_cache: cacheDir,
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
  }

  try {
    execFileSync('mkdir', ['-p', cacheDir, projectDir])
    await writeFile(userConfig, '', 'utf8')
    await writeFile(globalConfig, '', 'utf8')
    execFileSync(
      'npm',
      ['install', '--prefix', projectDir, `${packageName}@${version}`, `--registry=${registry}`, '--no-audit', '--no-fund'],
      { stdio: 'inherit', env: cleanEnv },
    )

    const pkgDir = resolve(projectDir, 'node_modules', packageName)
    const manifest = JSON.parse(await readFile(resolve(pkgDir, 'package.json'), 'utf8'))
    if (manifest.name !== packageName) {
      throw new Error(`Installed package name mismatch: ${manifest.name} !== ${packageName}`)
    }
    if (manifest.version !== version) {
      throw new Error(`Installed package version mismatch: ${manifest.version} !== ${version}`)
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
    execFileSync(
      'npm',
      [
        'install',
        '--prefix',
        projectDir,
        `@deepseek-ai/dsh-home-paths@${dshVersion}`,
        `@deepseek-ai/dsh-mcp-client@${dshVersion}`,
        `--registry=${registry}`,
        '--no-audit',
        '--no-fund',
      ],
      { stdio: 'inherit', env: cleanEnv },
    )

    const hostMod = await import(pathToFileURL(resolve(pkgDir, 'lib/index.js')).href)
    if (typeof hostMod.apply !== 'function') {
      throw new Error('Published host module does not export apply()')
    }

    return {
      ok: true,
      packageName,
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
