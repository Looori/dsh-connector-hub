# dsh-connector-hub

English · [简体中文](https://github.com/Looori/dsh-connector-hub/blob/main/packages/connector-hub/README.zh-CN.md)

A community connector hub for [DeepSeek Harness](https://github.com/DeepSeek-AI/deepseek-harness) (DSH). Browse a curated catalog in the **Connectors** tab, connect remote MCP services, and keep credentials in your OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service).

**This is a community plugin, not an official DeepSeek product.**

## Requirements

- macOS, Linux, or Windows (large credentials automatically chunk at ≤2 KiB per entry for Windows Credential Manager's 2.5 KiB limit; CI covers Linux E2E and Windows unit/build checks with local macOS pre-release verification; interactive native Windows/Linux desktop keyring UI smoke has not yet been manually verified)
- DeepSeek Harness `>=0.2.1-rc.5 <0.5.0`

## Install

Install `dsh-connector-hub` from the DSH **Plugins** page, open the **Connectors** tab, and choose a service on **Discover**. Complete its OAuth authorization or enter its API Key when prompted.

Or install it from a terminal into a named profile (`web` is the profile name; use your own):

```sh
dsh plugin --profile web add dsh-connector-hub
```

To move **Connectors** to the left sidebar, open **Plugins → dsh-connector-hub**, choose **Left sidebar** under **Connector entry location**, and select **Save**. The entry moves immediately, and DSH remembers the selection after restart.

The catalog includes:

| Connector | Authentication |
| --- | --- |
| Notion | OAuth |
| Xmind (China) | OAuth |
| Amap | API Key |
| Baidu Map | API Key |
| Tencent Docs | API Key |
| Qichacha | OAuth (authorization code + PKCE) |
| GitHub | OAuth (device flow, read-only selected toolsets) |
| Gitee | API Key (personal access token) |
| Tencent Maps | API Key |
| Flight Master Aviation Data | API Key |
| DiDi | API Key |
| Wind Stock Data | API Key |
| VariFlight | API Key |
| Tencent Meeting | Personal token |
| WeCom Messaging | API Key |
| Kuaidi100 | API Key (enterprise authorization key) |
| iFinD | API Key |
| Tencent Weiyun | API Key |
| Canva China | OAuth (authorization code + PKCE) |
| CamScanner | OAuth (authorization code + PKCE) |

GitHub uses device authorization and shows a one-time code in the authorization dialog. Existing Qichacha and GitHub API Key connections keep working unchanged until you explicitly apply the catalog update and complete OAuth. Cancelling or failing that authorization preserves the previous connection and credential.

Enter the raw credential shown by the provider. For services that require Bearer authentication, the gateway adds the prefix and avoids duplicating it if already present.

Connected tools are mounted at the profile root and become available to sessions in that profile. From the conversation composer bar, you can toggle connected connectors on or off per session (persisted across restarts, inherited by subagents, and enforced via `agent.ctx.tools.restrict()` plus `tools.guard()` covering both `mcp__<id>__*` tools and shared `dsh-mcp-resources` tools by `exec.arguments.server`). You can also add controlled Bring-Your-Own (`byo-*`) remote Streamable HTTP MCP connectors (marked **Custom / Unverified**, defaulting to read-only with `resources/*` blocked), probe, remount, configure **Tool permissions** (gateway-level read-only guardrails, per-tool allow/disable controls, **Allow MCP resource access (`resources/*`)**, and per-connector **On-demand tool loading** via `load_tools` on DSH `>=0.3.0` with automatic eager fallback on `0.2.x`), disable, re-enable, replace credentials, or remove a connector from **Yours**.

## Credential storage and network behavior

- API Keys and OAuth tokens are stored in your OS keychain under service `dsh-connector-hub`; the account is the connector ID. Credentials exceeding 2 KiB are transparently stored across generation-stamped, SHA-256-verified chunks to stay safely below Windows Credential Manager's 2.5 KiB limit while keeping smaller entries in the single-entry format.
- Non-secret configuration is stored in `$DSH_HOME/connector-hub/connectors.json` (shared across profiles), and per-session connector toggles are stored in `$DSH_HOME/connector-hub/session-policies.json` (`0o600`, no credentials).
- OAuth access tokens refresh automatically. Concurrent Desktop and dsh web processes coordinate refreshes to avoid invalidating each other's rotated refresh tokens.
- MCP clients connect through a loopback-only credential gateway. Credentials are injected there and are not written into MCP client configuration.
- Optional **Read-only guardrail**, per-tool filters, and **Allow MCP resource access (`resources/*`)** are enforced directly in the local credential gateway: blocked tools are stripped from `tools/list` responses and hard-blocked on `tools/call`, and disabled `resources/*` (plus `completion/complete` with `ref/resource`) are blocked before credentials or requests leave your machine. Read-only mode allows only `resources/list`, `resources/templates/list`, and `resources/read`, blocking `resources/subscribe`, `resources/unsubscribe`, and unknown `resources/*` methods.
- Curated catalog upstream URLs and auth settings are snapshotted at connect time. Custom BYO connectors are sandboxed under the disjoint `byo-` namespace with explicit trust confirmation, **Custom / Unverified** badges, blocked 3xx redirects, DNS/metadata SSRF guards, and fail-closed defaults (`readOnly: true`, `allowResources: false`).
- Known upstream limitation: DSH's `mcp-resource-servers` and `mcp:<server>` system prompt sections still list mounted server names and server `instructions` even when `allowResources` is off or a connector is disabled in a session (all actual `resources/*` and shared resource tool calls are blocked fail-closed).

Removing a connector deletes its local credential. Where supported, the plugin also makes a best-effort remote token revocation request.

## Phase 1 limitations

- Remote Streamable HTTP MCP services only; no local stdio connectors.
- Custom BYO connectors support remote Streamable HTTP endpoints only (marked **Custom / Unverified**; no local stdio connectors).
- No per-tool-call approval flow inside the hub (use DSH tool approval and **Tool permissions** / per-session connector switches instead).
- Startup reconnect automatically retries transient network, timeout, and HTTP 5xx failures with bounded backoff; exhausted or permanent failures still require **Remount**.
- Duplicate-name guidance only covers mount failures observed by this plugin. If this plugin mounts first and a manually configured MCP client with the same name fails afterward, that error appears only in the DSH logs.

## Development

See the [repository README](https://github.com/Looori/dsh-connector-hub#readme) for development commands, tests, and project documentation.

## License

[MIT](LICENSE)
