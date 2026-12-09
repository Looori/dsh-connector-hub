import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateCatalog } from '../../catalog/scripts/validate.mjs'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'

/**
 * Install the published npm package into an empty directory with an isolated cache
 * and empty npm config, verifying manifest, packed files, catalog schema, and ESM loadability.
 */
export async function verifyCleanNpmInstall(packageName, version, options = {}) {
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
  const root = await mkdtemp(join(tmpdir(), 'dsh-connector-hub-clean-install-'))
  const cacheDir = join(root, 'npm-cache')
  const projectDir = join(root, 'project')
  try {
    execFileSync('mkdir', ['-p', cacheDir, projectDir])
    execFileSync(
      'npm',
      ['install', '--prefix', projectDir, `${packageName}@${version}`, `--registry=${registry}`, '--no-audit', '--no-fund'],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          npm_config_cache: cacheDir,
          npm_config_userconfig: '/dev/null',
          npm_config_globalconfig: '/dev/null',
        },
      },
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
    })
    console.log(
      `Clean npm install verified: ${res.packageName}@${res.version} ` +
      `(catalog ${res.catalogRevision}, ${res.connectorCount} connectors)`,
    )
  }
}
