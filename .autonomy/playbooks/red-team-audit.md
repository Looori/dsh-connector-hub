# Playbook: Independent Red-Team Security Audit

## Mandate
Act as an adversarial, read-only security reviewer with **veto power** over Tier 1 and Tier 2 changes. Assume the builder made a subtle security mistake and actively try to break the diff.

## Mandatory Attack Surface Checklist
1. **Credential Containment**: Can any API key, OAuth access token, refresh token, or `X-Connector-Hub-Key` leak into `connectors.json`, DSH configs, HTTP error messages, browser responses, console/audit logs, or telemetry?
2. **Gateway Boundary & SSRF**: Does `/c/<id>/mcp` strictly forward only to the persisted connector URL? Are hop-by-hop, Cookie, Authorization, and `X-Connector-Hub-Key` headers stripped or strictly controlled? Is constant-time comparison preserved?
3. **Catalog Trust Boundary**: Could a catalog update silently redirect an existing user's stored credentials to a different URL or auth target without explicit user confirmation? Are non-HTTPS remotes rejected outside test loopback?
4. **OAuth & Concurrency**: Are PKCE, one-time `state`, RFC 9207 `iss`, fixed/random port rules, cross-process refresh lock, and `invalid_grant` unmount semantics intact?
5. **Supply Chain & CI**: Could untrusted PRs access `AUTONOMY_APP_PRIVATE_KEY` or trigger `environment: npm` OIDC publishing? Are v1/v2 catalog channels untouched?

## Verdict
- Output `RED_TEAM_VERDICT: PASS` only when zero high/medium findings remain.
- Any finding blocks merge until fixed and re-audited; add a regression test for every confirmed finding.
