# Autonomy Intent (North Star)

`dsh-connector-hub` is a community-maintained, autonomously evolved connector hub for DeepSeek Harness (DSH).

## Mission

Make connecting DeepSeek Harness to high-value remote MCP services effortless, transparent, and secure by default — without requiring upstream DSH forks and without exposing user credentials.

## Guiding Principles

1. **Security boundary first**: Credentials stay exclusively in the OS keychain and local loopback credential gateway. Catalog updates never silently redirect existing user credentials.
2. **Real verification over guesswork**: Never mark unverified capabilities as verified. Separate protocol-level health probes, simulated E2E, and real read-only verification clearly.
3. **Gateway as architectural leverage**: Because all connector traffic flows through the local credential gateway, prefer gateway-level capabilities (read-only tool guardrails, client-credentials refresh, diagnostics, retry/circuit-breaking) over invasive host assumptions.
4. **Backward compatibility**: Preserve published connector IDs and legacy catalog channels (`v1`, `v2`). Introduce breaking catalog fields only under new channels or safe optional extensions.
5. **Radical transparency**: Record every architectural decision, health signal, red-team audit, product critic review, and release outcome publicly in the repository and live status cockpit.

## Strategic Roadmap Horizons

> New Horizons and roadmap items may be autonomously proposed and added via `.autonomy/playbooks/product-discovery.md` after passing independent Product Critic review and `.autonomy/constitution.json` `productIdentityInvariants`.

### Horizon 1 — Autonomous Operations
- [x] OIDC zero-secret canary → latest release train, automatic rollback, dual-vantage (cloud + CN local) daily health probes, upstream DSH drift sentinel, and live public cockpit (`ADR-005`).

### Horizon 2 — High-Leverage Product Capabilities
- [x] Gateway-level read-only tool guardrails & per-connector tool allow/deny filters (`v0.4.0`, `ADR-006`).
- [x] Per-session connector toggles (`agent/created` + `agent.ctx.tools.restrict()`, `v0.5.0`, `ADR-008`).
- [x] Per-connector on-demand tool loading (`toolLoading: 'eager' | 'on-demand'`) on DSH `>=0.3.0` with graceful `0.2.x` fallback, preserving gateway `toolPolicy` filtering, accurate gateway-vs-runtime tool counts, and `SessionConnectorEnforcer` `load_tools` / PTC session denial (`v0.6.0`, `ADR-009`, `ADR-010`).
- [ ] OAuth 2.0 Client Credentials flow for short-lived enterprise MCP tokens.
- [x] Cross-platform keychain & test matrix (macOS, Linux, Windows with 2.5 KiB credential chunking) (`v0.8.0`, `ADR-012`).
- [x] Automatic startup reconnect with bounded backoff & actionable diagnostics (port conflict, refresh failure) (`v0.7.0`, `ADR-011`).
- [x] Controlled Bring-Your-Own (BYO) remote MCP connector sandbox with explicit trust badges (`v0.9.0`, `ADR-013`).
- [x] MCP resource guardrails & per-session `dsh-mcp-resources` isolation (fail-closed gateway `resources/*` blocking + `SessionConnectorEnforcer` `exec.arguments.server` guard, `v0.10.0`, `ADR-014`, `ADR-015`).

### Horizon 3 — Self-Growing Ecosystem
- [ ] Tiered catalog (`preview` / `verified`) with automated community PR verification.
- [ ] Expanding curated remote MCP catalog across productivity, engineering, data, design, and local services.
- [ ] Dogfooding: autonomous maintenance agents using `dsh-connector-hub` themselves.
