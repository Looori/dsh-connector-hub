# Playbook: Build & Verify

## Isolation Invariants
- Work exclusively in an isolated git branch or git worktree.
- Never read or modify the host machine's real `~/.dsh`, personal OS keychain, or personal Desktop profile.
- Tests must use temporary directories, in-memory/fake keychains, and local mock HTTP/MCP/OAuth servers.

## Implementation Steps
1. Implement the scoped change cleanly, preserving backward compatibility with `engines.dsh`.
2. Add or update unit tests and (when Host/UI/OAuth/gateway behavior changes) Playwright / DSH E2E tests.
3. If `catalog/` changed, run `pnpm catalog:build` twice and verify byte-for-byte determinism.
4. Run full local verification:
   - `pnpm run autonomy:constitution`
   - `pnpm test`
   - `pnpm typecheck`
   - `pnpm build`
5. For Tier 1 or Tier 2 changes, invoke `playbooks/red-team-audit.md` in a **separate read-only review context** before merging or setting `.autonomy/release-intent.json`.
6. When releasing a new npm version, update `.autonomy/release-intent.json` with a fresh `id`, target `version`, `mode: "full-release"` (or `"canary-only"` for verification), and bilingual `notes`.
