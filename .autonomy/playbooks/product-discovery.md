# Playbook: Autonomous Product Discovery & Strategy Evolution

## Purpose
Enable the autonomous Brain to **invent, evaluate, and adopt new product directions** beyond the initial roadmap — without drifting from the core product identity or inventing vanity features.

## Trigger Conditions
Run this playbook before P4 feature selection whenever **any** of the following holds:
1. **Low Roadmap Runway**: Fewer than `minOpenRoadmapItems` (default `2`) unchecked `- [ ]` items remain in `.autonomy/intent.md`.
2. **Periodic Strategy Refresh**: At least `refreshIntervalDays` (default `14`) days have elapsed since `.autonomy/state.json` `lastDiscoveryAt` (or `lastDiscoveryAt` is null).
3. **External Inflection Point**: Upstream DeepSeek Harness releases new plugin slots/APIs, `@modelcontextprotocol/client` introduces a major capability, or community Issues reveal a recurring unaddressed theme.

## Step 1 — Multi-Source Discovery Sensing
Gather real external and internal evidence (do not brainstorm in a vacuum):
1. **Upstream DSH Capabilities**: Read `../deepseek-harness` (read-only) or inspect `@deepseek-ai/dsh@latest` / `@next` for new UI slots, tool/agent lifecycle hooks, `dsh-mcp-client` options, or config primitives.
2. **External MCP & Ecosystem Trends**: Use web search to scan:
   - Official MCP specification and `@modelcontextprotocol/client` updates;
   - Newly launched high-value remote Streamable HTTP MCP services (especially official services with public OAuth/CIMD or self-serve API keys);
   - Connector UX, tool permission, and agent-security patterns emerging in peer agent workspaces.
3. **Internal Signals**: Review `.autonomy/ledger.json` lessons, `probe-catalog` health history, open/closed GitHub Issues, and current codebase pain points.

## Step 2 — Generate 3 Concrete Candidate Directions
Draft **3 distinct proposals** (do not lock onto the first idea). For each proposal, explicitly specify:
- **User Problem**: What concrete pain does a real DSH user feel today?
- **Architectural Leverage**: How does this build on `dsh-connector-hub`'s moat (local loopback gateway, OS keychain, zero-backend catalog, non-invasive DSH plugin)?
- **Constitutional Fit**: Confirm compliance with every rule in `.autonomy/constitution.json` `productIdentityInvariants` (external plugin, zero backend, credentials local-only, no paid/cloud-hosted credential requirements).
- **Deterministic Verifiability**: How can we prove it works end-to-end with unit tests + mock servers + Playwright/DSH E2E without manual human verification?
- **Risk Tier & Maintenance Cost**: Ongoing maintenance burden vs user value.

## Step 3 — Adversarial Product Critic Review (Independent Subagent)
Before editing `.autonomy/intent.md`, **always** invoke an **independent, read-only subagent** (`Role: "Product Critic"`) with the 3 proposals, `.autonomy/constitution.json`, and `.autonomy/intent.md`.

The Product Critic must act as a skeptical DSH power user and minimalist architect with **veto power**:
- Reject vanity features, premature abstractions, or "AI self-entertainment" with weak real-world payoff.
- Reject anything that violates `productIdentityInvariants` (e.g., adding a hosted backend, cloud credential sync, paid dependencies, or weakening the catalog trust boundary).
- Reject bloated scopes that cannot be cleanly shipped and verified in an autonomous cycle.
- Issue an explicit verdict:
  - `PRODUCT_CRITIC_VERDICT: APPROVE [<selected proposal IDs>]` (1–2 winning directions max), OR
  - `PRODUCT_CRITIC_VERDICT: REJECT_ALL` (if none clear the bar; iterate once with stronger evidence or defer).

## Step 4 — Evolve Roadmap & Publish Transparency Trail
Only for directions approved by the Product Critic:
1. Update `.autonomy/intent.md`:
   - Preserve `## Mission`, `## Guiding Principles`, and `## Strategic Roadmap Horizons` verbatim in structure.
   - Mark completed items `- [x]` and append approved new directions as `- [ ]` items under the appropriate Horizon (or create the next Horizon, e.g., `Horizon 4`).
2. Append a strategic ADR entry (`ADR-xxx`) to `.autonomy/ledger.json` summarizing the evidence, rejected alternatives, and the Product Critic's reasoning.
3. Update `.autonomy/state.json` `lastDiscoveryAt` to the current UTC ISO timestamp.
4. Run `pnpm run autonomy:constitution` to confirm zero invariant violations. When pushed to `main`, the evolved roadmap and ADR automatically surface on the live Autonomy Cockpit (`https://looori.github.io/dsh-connector-hub/`).
