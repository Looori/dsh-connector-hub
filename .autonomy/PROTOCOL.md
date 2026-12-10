# Brain-Body Autonomy Protocol

This repository separates the **Body** (deterministic cloud execution in GitHub Actions) from the **Brain** (pluggable autonomous engineering agent) through version-controlled files under `.autonomy/` and standard GitHub Issues/PRs.

This guarantees zero-pain migration between **Hybrid Mode (Scheme B: local Mac Brain + Cloud Body)** and **Cloud-Only Mode (Scheme A: Cloud Runner Brain + Cloud Body)** without changing any workflow, constitution rule, or release pipeline.

## Architecture Contract

```text
+-------------------------------------------------------------------+
|  CLOUD BODY (GitHub Actions, 7x24, sole npm & Pages publisher)    |
|  - Sensors:  autonomy-sentinel.yml (DSH matrix + cloud health)    |
|  - Immune:   ci.yml (constitution-check + multi-version E2E)      |
|  - Sync:     catalog-sync.yml (Tier 0 catalog v3 + cockpit)       |
|  - Release:  release.yml (OIDC canary -> verify -> latest ->      |
|              market/site sync -> rollback circuit breaker)        |
+---------------------------+---------------------------------------+
                            |
           GitHub Issues / PRs + .autonomy/* JSON
                            |
+---------------------------v---------------------------------------+
|  PLUGGABLE BRAIN (Scheme B: Mac Automation | Scheme A: Cloud API) |
|  1. Read .autonomy/{constitution,intent,state,ledger,watchlist}   |
|  2. Read live signals (cloud + local-cn probes) & GitHub Issues   |
|  3. Refresh strategy when due via playbooks/product-discovery     |
|     (upstream/web sensing -> independent Product Critic review)   |
|  4. Pick highest-impact work item via playbooks/triage-and-plan   |
|  5. Build in isolated worktree via playbooks/build-and-verify     |
|  6. Run independent Red-Team audit via playbooks/red-team-audit   |
|  7. Open PR (or commit release-intent.json on main for release)   |
+-------------------------------------------------------------------+
```

## Emergency Stop & Circuit Breaker

1. **Human kill switch**: Set repository variable `AUTONOMY_MODE=paused` in GitHub Settings (`Variables → Actions`). Every mutating workflow (`autonomy-sentinel`, `catalog-sync`, `release`) checks this first and exits cleanly without mutating npm or GitHub Pages.
2. **Automatic circuit breaker**: If post-publish verification fails and triggers an automatic `latest` rollback, `release.yml` sets `.autonomy/state.json` status to `cooldown`, increments `consecutiveFailures`, and opens an `autonomy:incident` Issue. Automated releases stay paused until a recovery PR resolves the incident and resets state to `active`.

## GitOps Release Intent Contract

Releases always execute on `refs/heads/main` (preserving strict GitHub Environment `npm` branch policies). To trigger a release, the Brain updates `.autonomy/release-intent.json`:

```json
{
  "id": "rel-2026-12-09-01",
  "mode": "canary-only",
  "version": "0.3.5",
  "tier": 1,
  "notes": {
    "zh": "发布说明",
    "en": "Release notes"
  }
}
```

Supported `mode` values:
- `"idle"`: No release action.
- `"canary-only"`: Publishes `<version>-canary.<run>` to `npm@next` via OIDC and runs clean-room install + DSH smoke verification without touching `latest` or `market/`.
- `"full-release"`: Runs canary verification → publishes `<version>` to `npm@latest` via OIDC → runs clean-room install & DSH smoke verification → updates `market/releases.json`, `market/index.json`, `looori.github.io`, and GitHub Release. Automatically rolls back `latest` if post-publish verification fails.
- `"rollback"`: Emergency `npm dist-tag` revert of `latest` to `rollbackVersion`.

## Switching from Scheme B to Scheme A

1. Keep `.autonomy/`, `scripts/autonomy/`, and all existing workflows untouched.
2. Add one scheduled cloud Brain workflow invoking your chosen model runner with `.autonomy/playbooks/` and the existing `AUTONOMY_APP_ID` / `AUTONOMY_APP_PRIVATE_KEY` app token.
3. Disable the local Mac schedule. Zero pipeline or protocol edits required.
