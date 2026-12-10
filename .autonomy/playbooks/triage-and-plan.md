# Playbook: Triage & Plan

## Trigger
Run periodically (or upon arrival of `autonomy:incident`, `autonomy:upstream-alert`, or community Issues/PRs).

## Inputs
1. `.autonomy/constitution.json`, `.autonomy/intent.md`, `.autonomy/state.json`, `.autonomy/ledger.json`
2. Latest probe outputs (`scripts/autonomy/probe-upstream.mjs`, `scripts/autonomy/probe-catalog.mjs`)
3. Open GitHub Issues and PRs on `Looori/dsh-connector-hub`

## Priority Order (strict)
1. **P0 — Active Incident / Cooldown Recovery**: Resolve open `autonomy:incident` issues or post-release rollbacks first.
2. **P1 — Upstream DSH Breakage / Security Regression**: Fix failing `next` / `latest` DSH compatibility or security vulnerabilities.
3. **P2 — Catalog Drift & Broken Connectors**: Repair drifted endpoints, OAuth metadata, icons, or broken help URLs.
4. **P3 — Community PRs & High-Signal User Issues**: Review, verify, and merge validated community contributions or bug reports.
5. **P4 — Autonomous Strategy Refresh & Strategic Horizon Features**:
   - First check `playbooks/product-discovery.md` trigger conditions (open `- [ ]` roadmap items in `.autonomy/intent.md` < `minOpenRoadmapItems`, OR ≥ `refreshIntervalDays` elapsed since `state.json.lastDiscoveryAt`, OR major upstream DSH/MCP inflection point).
   - If triggered, run `playbooks/product-discovery.md` (external/upstream sensing → 3 candidate directions → independent `Product Critic` subagent review → evolve `.autonomy/intent.md` + strategic ADR in `.autonomy/ledger.json` + update `state.json.lastDiscoveryAt`).
   - Then select the single highest `(Impact × Confidence) / Risk` unchecked `- [ ]` item from `.autonomy/intent.md` (provided ≥ 48 hours have elapsed since the previous stable feature release).

## Output
- Pick **one** well-scoped work item per cycle (never mix unrelated changes).
- Classify Risk Tier (`0`, `1`, or `2`) per `.autonomy/constitution.json`.
- For Tier 2 items, write a concise RFC/ADR entry in `.autonomy/ledger.json` stating problem, security impact, backward compatibility, and verification plan before coding.
