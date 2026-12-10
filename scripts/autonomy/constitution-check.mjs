import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCatalog } from '../../catalog/scripts/build.mjs'
import { validateCatalog } from '../../catalog/scripts/validate.mjs'
import { buildMarketIndex } from '../../market/build.mjs'
import { validateMarketIndex } from '../../market/validate.mjs'

const defaultRepoRoot = fileURLToPath(new URL('../../', import.meta.url))
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const SECRET_PATTERNS = [
  { name: 'github-pat', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'github-fine-grained-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { name: 'npm-token', regex: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { name: 'pem-private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

/**
 * Enforce machine-verifiable constitutional invariants across the repository,
 * catalog, market index, package metadata, optional site checkout, and git diff.
 */
export async function runConstitutionCheck(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot)
  const siteRoot = options.siteRoot ? resolve(options.siteRoot) : null
  const violations = []
  const warnings = []

  const constitution = await readJson(resolve(repoRoot, '.autonomy/constitution.json'), 'constitution', violations)
  const state = await readJson(resolve(repoRoot, '.autonomy/state.json'), 'state', violations)
  const ledger = await readJson(resolve(repoRoot, '.autonomy/ledger.json'), 'ledger', violations)
  const releaseIntent = await readJson(resolve(repoRoot, '.autonomy/release-intent.json'), 'release-intent', violations)

  if (state) validateState(state, violations)
  if (ledger) validateLedger(ledger, violations)
  if (releaseIntent) validateReleaseIntent(releaseIntent, violations)

  if (!constitution) {
    return buildReport({ violations, warnings, changedFiles: [], riskTier: 2, catalogRevision: null })
  }

  // 1. Validate package metadata & product identity invariants
  const pkgPath = resolve(repoRoot, 'packages/connector-hub/package.json')
  const pkg = await readJson(pkgPath, 'packages/connector-hub/package.json', violations)
  if (pkg) checkPackageInvariants(pkg, constitution.packageInvariants, violations)
  await checkProductIdentityInvariants(repoRoot, constitution.productIdentityInvariants, violations)

  // 2. Validate catalog schema, frozen IDs, and snapshot parity
  let catalogRevision = null
  try {
    const built = await buildCatalog({
      sourceRoot: resolve(repoRoot, 'catalog'),
      snapshotPath: resolve(repoRoot, 'packages/connector-hub/catalog/index.json'),
    })
    catalogRevision = built.catalog.revision
    const schemaErrors = validateCatalog(built.catalog)
    for (const err of schemaErrors) violations.push(`catalog: ${err}`)

    const presentIds = new Set(built.catalog.connectors.map(c => c.id))
    for (const frozenId of constitution.frozenConnectorIds ?? []) {
      if (!presentIds.has(frozenId)) {
        violations.push(`catalog: frozen connector id "${frozenId}" was removed or renamed`)
      }
    }
  } catch (error) {
    violations.push(`catalog build failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // 3. Validate market index parity
  try {
    const builtMarket = await buildMarketIndex({
      sourceRoot: resolve(repoRoot, 'market'),
      repoRoot,
      snapshotPath: resolve(repoRoot, 'market/index.json'),
    })
    const marketErrors = validateMarketIndex(builtMarket.index)
    for (const err of marketErrors) violations.push(`market: ${err}`)
  } catch (error) {
    violations.push(`market build failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // 4. Verify frozen legacy site channels (v1 / v2) when a site checkout is supplied
  if (siteRoot) {
    for (const [channel, spec] of Object.entries(constitution.frozenCatalogChannels ?? {})) {
      const target = resolve(siteRoot, spec.path)
      if (!existsSync(target)) {
        violations.push(`site: frozen catalog channel ${channel} missing at ${spec.path}`)
        continue
      }
      const digest = sha256(await readFile(target))
      if (digest !== spec.sha256) {
        violations.push(`site: frozen catalog channel ${channel} hash drifted (${digest} !== ${spec.sha256})`)
      }
    }
  }

  // 5. Inspect changed files (when provided or discoverable via git)
  const changedFiles = Array.isArray(options.changedFiles)
    ? options.changedFiles
    : detectChangedFiles(repoRoot, options.baseRef)

  const forbiddenPrefixes = constitution.securityRules?.forbiddenCommitPathPrefixes ?? []
  const ignoreScanPrefixes = constitution.securityRules?.secretScanIgnorePrefixes ?? []

  for (const file of changedFiles) {
    if (forbiddenPrefixes.some(prefix => file === prefix || file.startsWith(prefix))) {
      violations.push(`git: forbidden local-only path staged or changed: ${file}`)
    }
    const fullPath = resolve(repoRoot, file)
    if (!existsSync(fullPath)) continue
    if (ignoreScanPrefixes.some(prefix => file.startsWith(prefix))) continue
    const content = await readFile(fullPath, 'utf8').catch(() => '')
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(content)) {
        violations.push(`security: potential ${pattern.name} secret detected in ${file}`)
      }
    }
  }

  // 6. Classify change risk tier
  const riskTier = classifyRiskTier(changedFiles, constitution.riskTiers)
  if (changedFiles.some(file => file.startsWith('catalog/connectors/'))) {
    warnings.push('Catalog connector YAML modified: ensure remote/auth drift preserves explicit user update confirmation.')
  }
  if (changedFiles.includes('.autonomy/intent.md')) {
    warnings.push('Roadmap .autonomy/intent.md modified: verify independent Product Critic verdict and strategic ADR in .autonomy/ledger.json.')
  }

  return buildReport({ violations, warnings, changedFiles, riskTier, catalogRevision })
}

export function classifyRiskTier(changedFiles, riskTiers) {
  if (!changedFiles || changedFiles.length === 0) return 0
  const tier2 = riskTiers?.tier2?.pathPrefixes ?? []
  const tier1 = riskTiers?.tier1?.pathPrefixes ?? []
  let maxTier = 0
  for (const file of changedFiles) {
    if (tier2.some(prefix => file === prefix || file.startsWith(prefix))) {
      return 2
    }
    if (tier1.some(prefix => file === prefix || file.startsWith(prefix))) {
      maxTier = Math.max(maxTier, 1)
    } else if (!(riskTiers?.tier0?.pathPrefixes ?? []).some(prefix => file === prefix || file.startsWith(prefix))) {
      // Unknown root/source paths default conservatively to Tier 1
      maxTier = Math.max(maxTier, 1)
    }
  }
  return maxTier
}

function checkPackageInvariants(pkg, inv, violations) {
  if (!inv) return
  if (pkg.name !== inv.name) violations.push(`package.json: name must remain "${inv.name}"`)
  if (!SEMVER_PATTERN.test(String(pkg.version ?? ''))) {
    violations.push(`package.json: version "${pkg.version}" is not valid semver`)
  }
  if (pkg.repository?.url !== inv.repositoryUrl || pkg.repository?.directory !== inv.repositoryDirectory) {
    violations.push('package.json: repository metadata drifted (required for npm OIDC provenance)')
  }
  if (pkg.dsh?.bundle?.patch !== inv.bundlePatch) {
    violations.push(`package.json: dsh.bundle.patch must remain "${inv.bundlePatch}"`)
  }
  if (pkg.dsh?.client?.platform !== inv.clientPlatform) {
    violations.push(`package.json: dsh.client.platform must remain "${inv.clientPlatform}"`)
  }
  for (const exp of inv.requiredExports ?? []) {
    if (!pkg.exports || !Object.hasOwn(pkg.exports, exp)) {
      violations.push(`package.json: missing required export "${exp}"`)
    }
  }
  for (const peer of inv.optionalPeers ?? []) {
    if (!pkg.peerDependencies?.[peer] || pkg.peerDependenciesMeta?.[peer]?.optional !== true) {
      violations.push(`package.json: optional peer invariant broken for "${peer}"`)
    }
  }
}

function validateState(state, violations) {
  const allowedStatuses = new Set(['active', 'paused', 'cooldown'])
  if (!allowedStatuses.has(state.status)) {
    violations.push(`.autonomy/state.json: invalid status "${state.status}"`)
  }
  if (!SEMVER_PATTERN.test(String(state.lastStableVersion ?? ''))) {
    violations.push('.autonomy/state.json: lastStableVersion must be valid semver')
  }
  if (!Number.isInteger(state.consecutiveFailures) || state.consecutiveFailures < 0) {
    violations.push('.autonomy/state.json: consecutiveFailures must be a non-negative integer')
  }
  if (state.lastDiscoveryAt !== undefined && state.lastDiscoveryAt !== null) {
    if (typeof state.lastDiscoveryAt !== 'string' || !Number.isFinite(Date.parse(state.lastDiscoveryAt))) {
      violations.push('.autonomy/state.json: lastDiscoveryAt must be null or a valid ISO timestamp')
    }
  }
}

async function checkProductIdentityInvariants(repoRoot, inv, violations) {
  if (!inv || typeof inv !== 'object') {
    violations.push('constitution: missing productIdentityInvariants')
    return
  }
  const requiredFlags = [
    'mustRemainExternalDshPlugin',
    'mustRemainZeroBackend',
    'credentialsMustStayLocal',
    'forbidPaidOrCloudHostedCredentials',
    'requireIndependentProductCriticForStrategyShifts',
  ]
  for (const flag of requiredFlags) {
    if (inv[flag] !== true) {
      violations.push(`constitution: productIdentityInvariants.${flag} must remain true`)
    }
  }
  const intentPath = resolve(repoRoot, '.autonomy/intent.md')
  let intentText = ''
  try {
    intentText = await readFile(intentPath, 'utf8')
  } catch {
    violations.push('.autonomy/intent.md: file is missing or unreadable')
    return
  }
  for (const heading of inv.requiredIntentHeadings ?? []) {
    if (!intentText.includes(heading)) {
      violations.push(`.autonomy/intent.md: required heading "${heading}" is missing`)
    }
  }
  if (!/^- \[[ xX]\] /m.test(intentText)) {
    violations.push('.autonomy/intent.md: must contain at least one structured roadmap checklist item (- [ ] / - [x])')
  }
}

function validateLedger(ledger, violations) {
  if (!Array.isArray(ledger.decisions) || !Array.isArray(ledger.lessons)) {
    violations.push('.autonomy/ledger.json: decisions and lessons must be arrays')
  }
}

function validateReleaseIntent(intent, violations) {
  const allowedModes = new Set(['idle', 'canary-only', 'full-release', 'rollback'])
  if (!allowedModes.has(intent.mode)) {
    violations.push(`.autonomy/release-intent.json: unsupported mode "${intent.mode}"`)
  }
  if (typeof intent.id !== 'string' || intent.id.trim() === '') {
    violations.push('.autonomy/release-intent.json: id must be a non-empty string')
  }
  if (intent.mode !== 'idle' && intent.mode !== 'rollback' && !SEMVER_PATTERN.test(String(intent.version ?? ''))) {
    violations.push('.autonomy/release-intent.json: version must be valid semver when mode is active')
  }
  if (intent.mode === 'rollback' && !SEMVER_PATTERN.test(String(intent.rollbackVersion ?? ''))) {
    violations.push('.autonomy/release-intent.json: rollbackVersion must be valid semver for rollback mode')
  }
}

function detectChangedFiles(repoRoot, baseRef) {
  if (!baseRef) return []
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.split('\n').map(line => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

async function readJson(filePath, label, violations) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch (error) {
    violations.push(`${label}: failed to parse JSON (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function buildReport({ violations, warnings, changedFiles, riskTier, catalogRevision }) {
  return {
    ok: violations.length === 0,
    riskTier,
    catalogRevision,
    changedFileCount: changedFiles.length,
    violations,
    warnings,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const flag = name => {
    const idx = args.indexOf(name)
    return idx === -1 ? undefined : args[idx + 1]
  }
  const asJson = args.includes('--json')
  const report = await runConstitutionCheck({
    baseRef: flag('--base'),
    siteRoot: flag('--site'),
  })
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`Constitution check: ${report.ok ? 'PASS' : 'FAIL'} (risk tier: ${report.riskTier}, catalog: ${report.catalogRevision ?? 'unknown'})`)
    for (const warning of report.warnings) console.log(`  WARN: ${warning}`)
    for (const violation of report.violations) console.error(`  FAIL: ${violation}`)
  }
  if (!report.ok) process.exitCode = 1
}
