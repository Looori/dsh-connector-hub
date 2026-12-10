import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaultRepoRoot = fileURLToPath(new URL('../../', import.meta.url))
const defaultSiteRoot = fileURLToPath(new URL('../../../looori.github.io/', import.meta.url))

/**
 * Build the static zero-backend Autonomy Cockpit (status.json + index.html)
 * from curated catalog, market index, autonomy ledger/state, and optional live probe reports.
 */
export async function buildCockpit(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot)
  const catalog = JSON.parse(await readFile(resolve(repoRoot, 'packages/connector-hub/catalog/index.json'), 'utf8'))
  const market = JSON.parse(await readFile(resolve(repoRoot, 'market/index.json'), 'utf8'))
  const state = JSON.parse(await readFile(resolve(repoRoot, '.autonomy/state.json'), 'utf8'))
  const ledger = JSON.parse(await readFile(resolve(repoRoot, '.autonomy/ledger.json'), 'utf8'))
  const pkg = JSON.parse(await readFile(resolve(repoRoot, 'packages/connector-hub/package.json'), 'utf8'))
  const intentMarkdown = await readFile(resolve(repoRoot, '.autonomy/intent.md'), 'utf8').catch(() => '')
  const roadmap = parseRoadmapFromIntent(intentMarkdown)

  const healthSignal = options.healthSignal
    ?? (options.healthPath ? await readOptionalJson(resolve(options.healthPath)) : null)
  const upstreamSignal = options.upstreamSignal
    ?? (options.upstreamPath ? await readOptionalJson(resolve(options.upstreamPath)) : null)
  const previousStatus = options.previousStatus
    ?? (options.previousStatusPath ? await readOptionalJson(resolve(options.previousStatusPath)) : null)

  const healthById = new Map((healthSignal?.connectors ?? []).map(item => [item.id, item]))
  const previousHealthById = new Map(
    (previousStatus?.catalog?.connectors ?? [])
      .filter(item => item && typeof item.id === 'string' && isPlainObject(item.health))
      .map(item => [item.id, item.health]),
  )
  const generatedAt = options.generatedAt ?? new Date().toISOString()

  const connectors = catalog.connectors.map(connector => {
    const fresh = healthById.get(connector.id)
    const fallback = !healthSignal ? previousHealthById.get(connector.id) : null
    const source = fresh ?? fallback
    return {
      id: connector.id,
      name: connector.name,
      description: connector.description,
      publisher: connector.publisher,
      official: Boolean(connector.official),
      authType: connector.auth?.type ?? 'none',
      homepage: connector.homepage ?? null,
      health: source ? sanitizeHealth(source) : null,
    }
  })

  const preservedCatalog = !healthSignal && isPlainObject(previousStatus?.catalog) ? previousStatus.catalog : null
  const catalogSummary = healthSignal?.summary
    ?? (preservedCatalog && (preservedCatalog.summary || connectors.some(c => c.health))
      ? buildPreservedSummary(connectors, preservedCatalog.summary)
      : null)

  const status = {
    schemaVersion: 1,
    generatedAt,
    plugin: {
      name: pkg.name,
      version: pkg.version,
      enginesDsh: pkg.engines?.dsh ?? null,
      latestRecordedVersion: market.plugins?.[0]?.versions?.[0]?.version ?? pkg.version,
      releaseCount: market.plugins?.[0]?.versions?.length ?? 0,
    },
    autonomy: {
      status: state.status,
      runtimeBase: state.runtimeBase,
      activeHorizon: state.activeHorizon,
      lastStableVersion: state.lastStableVersion,
      lastDiscoveryAt: state.lastDiscoveryAt ?? null,
      consecutiveFailures: state.consecutiveFailures,
      decisionCount: ledger.decisions.length,
      lessonCount: ledger.lessons.length,
    },
    roadmap,
    upstream: upstreamSignal
      ? {
          probedAt: upstreamSignal.probedAt,
          dshLatest: upstreamSignal.upstream?.dsh?.distTags?.latest ?? null,
          dshNext: upstreamSignal.upstream?.dsh?.distTags?.next ?? null,
          mcpClientLatest: upstreamSignal.upstream?.mcpClient?.distTags?.latest ?? null,
          alerts: upstreamSignal.alerts ?? [],
        }
      : sanitizePreviousUpstream(previousStatus?.upstream),
    catalog: {
      revision: catalog.revision,
      count: catalog.connectors.length,
      probedAt: healthSignal?.probedAt ?? (typeof preservedCatalog?.probedAt === 'string' ? preservedCatalog.probedAt : null),
      vantage: healthSignal?.vantage ?? (typeof preservedCatalog?.vantage === 'string' ? preservedCatalog.vantage : null),
      summary: catalogSummary,
      connectors,
    },
    decisions: ledger.decisions,
    lessons: ledger.lessons,
  }

  const statusJson = `${JSON.stringify(status, null, 2)}\n`
  const html = renderCockpitHtml(status, catalog)
  return { status, statusJson, html }
}

/**
 * Publish index.html and status.json into <siteRoot>/dsh-connector-hub/ without touching
 * catalog/, oauth/, or plugin/. Preserves existing probe/upstream data when omitted.
 * Never commits or pushes.
 */
export async function publishCockpit(options = {}) {
  const siteRoot = resolve(options.siteRoot ?? defaultSiteRoot)
  if (!(await stat(resolve(siteRoot, '.git')).catch(() => null))) {
    throw new Error(`Site checkout is missing .git: ${siteRoot}`)
  }
  const targetDir = resolve(siteRoot, 'dsh-connector-hub')
  const htmlPath = resolve(targetDir, 'index.html')
  const statusPath = resolve(targetDir, 'status.json')
  const built = await buildCockpit({
    ...options,
    previousStatusPath: options.previousStatusPath ?? statusPath,
  })
  await atomicWrite(htmlPath, built.html)
  await atomicWrite(statusPath, built.statusJson)
  return {
    htmlPath,
    statusPath,
    catalogCount: built.status.catalog.count,
    version: built.status.plugin.latestRecordedVersion,
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeHealth(entry) {
  return {
    status: typeof entry.status === 'string' ? entry.status : 'unknown',
    httpStatus: typeof entry.httpStatus === 'number' ? entry.httpStatus : null,
    latencyMs: typeof entry.latencyMs === 'number' ? entry.latencyMs : null,
  }
}

function sanitizePreviousUpstream(upstream) {
  if (!isPlainObject(upstream)) return null
  return {
    probedAt: typeof upstream.probedAt === 'string' ? upstream.probedAt : null,
    dshLatest: typeof upstream.dshLatest === 'string' ? upstream.dshLatest : null,
    dshNext: typeof upstream.dshNext === 'string' ? upstream.dshNext : null,
    mcpClientLatest: typeof upstream.mcpClientLatest === 'string' ? upstream.mcpClientLatest : null,
    alerts: Array.isArray(upstream.alerts) ? upstream.alerts.filter(item => typeof item === 'string') : [],
  }
}

function buildPreservedSummary(connectors, prevSummary) {
  const healthy = connectors.filter(c => c.health?.status === 'healthy').length
  const degraded = connectors.filter(c => c.health?.status === 'degraded').length
  const down = connectors.filter(c => c.health?.status === 'down').length
  return {
    total: connectors.length,
    healthy,
    degraded,
    down,
    watchlistTotal: typeof prevSummary?.watchlistTotal === 'number' ? prevSummary.watchlistTotal : 0,
    watchlistReachable: typeof prevSummary?.watchlistReachable === 'number' ? prevSummary.watchlistReachable : 0,
  }
}

function renderCockpitHtml(status, catalog) {
  const iconById = Object.fromEntries(catalog.connectors.map(c => [c.id, c.icon]))
  const safeStatusJson = JSON.stringify({ status, icons: iconById }).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dsh-connector-hub · Autonomous Cockpit</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0b0d12;
      --panel: #121620;
      --border: #232a3b;
      --text: #e6ebf5;
      --muted: #93a1be;
      --accent: #5b8cff;
      --green: #2ecc71;
      --yellow: #f1c40f;
      --red: #e74c3c;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f8fc;
        --panel: #ffffff;
        --border: #dfe5f0;
        --text: #162033;
        --muted: #5a6882;
        --accent: #2c62ea;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
    }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 28px 20px 64px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 16px; align-items: center; margin-bottom: 24px; }
    h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 14px; margin-top: 4px; }
    .controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px;
      border-radius: 999px; border: 1px solid var(--border); background: var(--panel);
      font-size: 12px; color: var(--text); text-decoration: none;
    }
    button.pill { cursor: pointer; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; background: var(--muted); }
    .dot.healthy, .dot.active { background: var(--green); }
    .dot.degraded, .dot.cooldown, .dot.paused { background: var(--yellow); }
    .dot.down { background: var(--red); }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 24px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
    }
    .stat-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .stat-val { font-size: 22px; font-weight: 600; margin-top: 6px; }
    .stat-meta { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .section-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin: 28px 0 12px; }
    h2 { margin: 0; font-size: 18px; }
    input.search {
      padding: 8px 12px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--panel); color: var(--text); min-width: 240px; font-size: 14px;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
    .conn { display: flex; flex-direction: column; gap: 10px; }
    .conn-top { display: flex; gap: 12px; align-items: center; }
    .conn-icon { width: 36px; height: 36px; border-radius: 8px; flex-shrink: 0; background: #fff; padding: 3px; border: 1px solid var(--border); }
    .conn-name { font-weight: 600; font-size: 15px; }
    .conn-pub { font-size: 12px; color: var(--muted); }
    .conn-desc { font-size: 13px; color: var(--muted); flex: 1; }
    .tags { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; font-size: 11px; }
    .tag { padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .adr-title { font-weight: 600; font-size: 14px; }
    .adr-meta { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    footer { margin-top: 40px; padding-top: 16px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>dsh-connector-hub</h1>
        <div class="sub" id="subtitle"></div>
      </div>
      <div class="controls">
        <span class="pill"><span class="dot" id="autonomyDot"></span><span id="autonomyBadge"></span></span>
        <a class="pill" href="./catalog/v3/index.json">Catalog v3 JSON</a>
        <a class="pill" href="./plugin/index.json">Plugin Market JSON</a>
        <a class="pill" href="https://github.com/Looori/dsh-connector-hub" target="_blank" rel="noreferrer">GitHub</a>
        <button class="pill" id="langBtn" type="button">EN</button>
      </div>
    </header>

    <section class="stats" id="stats"></section>

    <div class="section-head">
      <h2 id="connectorsTitle"></h2>
      <input class="search" id="searchInput" type="search" />
    </div>
    <section class="grid" id="connectorGrid"></section>

    <div class="section-head"><h2 id="roadmapTitle"></h2></div>
    <section class="list" id="roadmapList"></section>

    <div class="section-head"><h2 id="ledgerTitle"></h2></div>
    <section class="list" id="ledgerList"></section>

    <footer>
      <span id="footerNote"></span>
      <span><a href="./status.json">status.json</a> · <a href="https://github.com/Looori/dsh-connector-hub/issues" target="_blank" rel="noreferrer">Issues</a></span>
    </footer>
  </div>

  <script>
    const DATA = ${safeStatusJson};
    let lang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    const copy = {
      zh: {
        subtitle: 'DeepSeek Harness 连接器市场 · 公开自治驾驶舱（社区插件，非官方产品）',
        connectors: '精选连接器目录',
        search: '搜索名称或服务提供方…',
        roadmap: '自治演进路线图',
        ledger: '自治架构决策（ADR）',
        version: '当前版本',
        catalog: '目录 v3 条目',
        health: '活体探活状态',
        upstream: '上游 DSH 雷达',
        unprobed: '等待探活',
        footer: '生成时间：',
      },
      en: {
        subtitle: 'Community Connector Hub for DeepSeek Harness · Live Autonomy Cockpit',
        connectors: 'Curated Connector Directory',
        search: 'Filter by name or publisher…',
        roadmap: 'Autonomous Roadmap',
        ledger: 'Autonomous Architecture Decisions (ADR)',
        version: 'Latest Release',
        catalog: 'Catalog v3 Entries',
        health: 'Live Health Probe',
        upstream: 'Upstream DSH Radar',
        unprobed: 'Pending probe',
        footer: 'Generated at: ',
      },
    };

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function render() {
      const t = copy[lang];
      const s = DATA.status;
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
      document.getElementById('langBtn').textContent = lang === 'zh' ? 'EN' : '中文';
      document.getElementById('subtitle').textContent = t.subtitle;
      document.getElementById('connectorsTitle').textContent = t.connectors + ' (' + s.catalog.count + ')';
      document.getElementById('searchInput').placeholder = t.search;
      const rm = s.roadmap || { completedCount: 0, openCount: 0, horizons: [] };
      document.getElementById('roadmapTitle').textContent = t.roadmap + ' (' + rm.completedCount + '/' + (rm.completedCount + rm.openCount) + ')';
      document.getElementById('ledgerTitle').textContent = t.ledger;
      document.getElementById('footerNote').textContent = t.footer + s.generatedAt;

      const dot = document.getElementById('autonomyDot');
      dot.className = 'dot ' + s.autonomy.status;
      document.getElementById('autonomyBadge').textContent = 'Autonomy: ' + s.autonomy.status.toUpperCase();

      const healthSummary = s.catalog.summary
        ? (s.catalog.summary.healthy + '/' + s.catalog.summary.total + ' OK')
        : t.unprobed;
      const healthMeta = s.catalog.probedAt
        ? (s.catalog.vantage + ' · ' + s.catalog.probedAt.slice(0, 16).replace('T', ' ') + 'Z')
        : 'credential-free probe';
      const upstreamVal = s.upstream?.dshLatest || '—';
      const upstreamMeta = s.upstream ? ('next: ' + (s.upstream.dshNext || 'n/a') + ' · engines: ' + (s.plugin.enginesDsh || '')) : (s.plugin.enginesDsh || '');

      document.getElementById('stats').innerHTML = [
        ['version', 'v' + s.plugin.latestRecordedVersion, 'npm dsh-connector-hub · ' + s.plugin.releaseCount + ' releases'],
        ['catalog', String(s.catalog.count), 'revision ' + s.catalog.revision],
        ['health', healthSummary, healthMeta],
        ['upstream', upstreamVal, upstreamMeta],
      ].map(([key, val, meta]) =>
        '<div class="card"><div class="stat-label">' + esc(t[key]) + '</div><div class="stat-val">' + esc(val) + '</div><div class="stat-meta">' + esc(meta) + '</div></div>'
      ).join('');

      renderConnectors();

      document.getElementById('roadmapList').innerHTML = (rm.horizons || []).map(h =>
        '<div class="card"><div class="adr-title">' + esc(h.title) + '</div>' +
        '<div class="conn-desc" style="margin-top:8px">' +
        h.items.map(item =>
          '<div style="margin:4px 0"><span class="dot ' + (item.done ? 'healthy' : '') + '" style="margin-right:8px"></span>' +
          (item.done ? '<s>' + esc(item.text) + '</s>' : esc(item.text)) + '</div>'
        ).join('') +
        '</div></div>'
      ).join('');

      document.getElementById('ledgerList').innerHTML = s.decisions.slice().reverse().map(d =>
        '<div class="card"><div class="adr-meta">' + esc(d.id) + ' · ' + esc(d.date) + ' · ' + esc(d.status) + '</div>' +
        '<div class="adr-title">' + esc(d.title) + '</div><div class="conn-desc">' + esc(d.summary) + '</div></div>'
      ).join('');
    }

    function renderConnectors() {
      const q = (document.getElementById('searchInput').value || '').trim().toLowerCase();
      const list = DATA.status.catalog.connectors.filter(c => {
        if (!q) return true;
        return [c.id, c.name?.zh, c.name?.en, c.publisher].filter(Boolean).join(' ').toLowerCase().includes(q);
      });
      document.getElementById('connectorGrid').innerHTML = list.map(c => {
        const icon = DATA.icons[c.id] || '';
        const h = c.health;
        const hBadge = h
          ? '<span class="tag"><span class="dot ' + esc(h.status) + '"></span> ' + esc(h.status) + (h.latencyMs ? ' · ' + h.latencyMs + 'ms' : '') + '</span>'
          : '';
        return '<div class="card conn">' +
          '<div class="conn-top">' +
            (icon ? '<img class="conn-icon" alt="" src="' + esc(icon) + '" />' : '') +
            '<div><div class="conn-name">' + esc(c.name?.[lang] || c.name?.en || c.id) + '</div><div class="conn-pub">by ' + esc(c.publisher) + '</div></div>' +
          '</div>' +
          '<div class="conn-desc">' + esc(c.description?.[lang] || c.description?.en || '') + '</div>' +
          '<div class="tags">' +
            '<span class="tag">' + esc(c.authType) + '</span>' +
            (c.official ? '<span class="tag">' + (lang === 'zh' ? '官方服务' : 'Official') + '</span>' : '') +
            hBadge +
          '</div>' +
        '</div>';
      }).join('');
    }

    document.getElementById('langBtn').addEventListener('click', () => { lang = lang === 'zh' ? 'en' : 'zh'; render(); });
    document.getElementById('searchInput').addEventListener('input', renderConnectors);
    render();
  </script>
</body>
</html>
`
}

export function parseRoadmapFromIntent(markdown) {
  const horizons = []
  let current = null
  for (const rawLine of String(markdown ?? '').split('\n')) {
    const line = rawLine.trim()
    const headingMatch = line.match(/^###\s+(.+)$/)
    if (headingMatch) {
      current = { title: headingMatch[1].trim(), items: [] }
      horizons.push(current)
      continue
    }
    const itemMatch = line.match(/^-\s+\[([ xX])\]\s+(.+)$/)
    if (itemMatch && current) {
      current.items.push({
        done: itemMatch[1].toLowerCase() === 'x',
        text: itemMatch[2].trim(),
      })
    }
  }
  const nonEmpty = horizons.filter(h => h.items.length > 0)
  const completedCount = nonEmpty.reduce((sum, h) => sum + h.items.filter(i => i.done).length, 0)
  const openCount = nonEmpty.reduce((sum, h) => sum + h.items.filter(i => !i.done).length, 0)
  return { completedCount, openCount, horizons: nonEmpty }
}

async function readOptionalJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

async function atomicWrite(path, contents) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, contents, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const flag = name => {
    const idx = args.indexOf(name)
    return idx === -1 ? undefined : args[idx + 1]
  }
  const siteRoot = flag('--target')
  const healthPath = flag('--health')
  const upstreamPath = flag('--upstream')

  if (siteRoot) {
    const res = await publishCockpit({ siteRoot, healthPath, upstreamPath })
    console.log(`Published cockpit (${res.catalogCount} connectors, v${res.version}) to ${res.htmlPath}`)
  } else {
    const built = await buildCockpit({ healthPath, upstreamPath })
    console.log(`Built cockpit (${built.status.catalog.count} connectors, html=${built.html.length} chars, status=${built.statusJson.length} chars)`)
  }
}
