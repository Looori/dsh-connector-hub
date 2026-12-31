# dsh-connector-hub

[English](README.md) · 简体中文

DeepSeek Harness（DSH）的社区连接器插件。你可以在「连接器」标签页浏览精选目录、连接远程 MCP 服务，并将凭据保存在系统钥匙串（macOS 钥匙串、Windows 凭据管理器、Linux Secret Service）中。[DeepSeek Harness 项目](https://github.com/DeepSeek-AI/deepseek-harness)

**这是由社区维护的第三方插件。**

## 安装要求

- macOS、Linux 或 Windows（超过 2 KiB 的凭据自动分片以兼容 Windows 凭据管理器 2.5 KiB 上限；CI 覆盖 Linux 端到端与 Windows 单测/构建，macOS 为本地发版前验证；Windows/Linux 桌面交互式钥匙串仍待真机验收）
- DeepSeek Harness `>=0.2.1-rc.5 <0.5.0`

## 安装与使用

在 DSH 的 Plugins 页安装 `dsh-connector-hub`。打开「连接器」标签页，在「发现」中选择服务，按提示完成 OAuth 授权或填写 API Key。

也可以在终端安装到指定 profile，将 `web` 换成你的 profile 名称。

```sh
dsh plugin --profile web add dsh-connector-hub
```

如需将「连接器」移到左侧导航栏，打开 **Plugins → dsh-connector-hub**，在「连接器入口位置」选择「左侧导航栏」并保存。入口立即切换，重启 DSH 后仍保留选择。

### 连接器与认证方式

| 连接器 | 认证方式 |
| --- | --- |
| Notion | OAuth |
| Xmind（中国版） | OAuth |
| 高德地图 | API Key |
| 百度地图 | API Key |
| 腾讯文档 | API Key |
| 企查查 | OAuth（授权码 + PKCE） |
| GitHub | OAuth（设备授权，指定工具集只读） |
| Gitee（码云） | API Key（个人访问令牌） |
| 腾讯地图（腾讯位置服务） | API Key |
| 航班管家（航空数据） | API Key |
| 滴滴出行 | API Key |
| 万得股票数据 | API Key |
| 飞常准 | API Key |
| 腾讯会议 | 个人令牌 |
| 企业微信（消息） | API Key |
| 快递100 | API Key（企业授权 Key） |
| 同花顺 iFinD | API Key |
| 腾讯微云 | API Key |
| Canva 可画 | OAuth（授权码 + PKCE） |
| 扫描全能王 | OAuth（授权码 + PKCE） |

GitHub 使用设备授权，授权弹窗会显示一次性验证码。企查查和 GitHub 的已有 API Key 连接，需要手动「应用更新」并完成 OAuth 授权后才会迁移。取消授权或授权失败时，插件会保留原有连接和凭据。

填写服务商提供的原始凭据即可。如果服务要求 Bearer 认证，网关会在凭据缺少 `Bearer` 前缀时自动补上。

连接成功后，工具会挂载到 profile 根，该 profile 下的所有会话都可以使用。在对话输入栏左侧可直接打开「会话连接器」按当前会话独立开关已启用的连接器（跨重启持久化、子智能体实时继承，并通过 `agent.ctx.tools.restrict()` 与 `tools.guard()` 同时拦截 `mcp__<id>__*` 及共享 `dsh-mcp-resources` 工具的 `exec.arguments.server`）。插件也支持添加受控的自定义（BYO，`byo-*`）远程 Streamable HTTP MCP 服务（显式标记「自定义 / 未审核」，默认只读且默认关闭 `resources/*`）。在「我的」页面还可试连、重新挂载、配置「工具权限」（网关层只读保护、单个工具开关、「允许访问 MCP 资源（`resources/*`）」，以及按连接器切换「按需加载工具」——在 DSH `>=0.3.0` 仅注册 `load_tools` 按需加载工具、`0.2.x` 自动回退全量加载）、停用或启用连接器、更换凭据及删除连接器。

## 凭据存储与网络行为

- API Key 和 OAuth 令牌保存在系统钥匙串中，服务名为 `dsh-connector-hub`，账户名为连接器 ID；超过 2 KiB 的凭据自动按带 SHA-256 校验的分片写入，兼容 Windows 凭据管理器 2.5 KiB 上限，小凭据保持单条目向后兼容。
- 普通配置保存在 `$DSH_HOME/connector-hub/connectors.json`（由各 profile 共享），按会话开关策略保存在 `$DSH_HOME/connector-hub/session-policies.json`（`0o600`，不包含凭据）。
- 插件支持自动刷新 OAuth 访问令牌。Desktop 和 dsh web 同时运行时会协调刷新操作，避免使对方轮换后的刷新令牌失效。
- MCP 客户端通过只监听本机回环地址的网关连接服务。网关在转发时注入凭据，MCP 客户端配置中不会写入这些凭据。
- 可选的「只读保护」、按工具开关与「允许访问 MCP 资源（`resources/*`）」直接在本地凭据网关执行：被拦截的工具会从 `tools/list` 响应中隐藏，且任何对应的 `tools/call`、`resources/*` 与 `ref/resource` 补全都会在凭据注入和发往远端服务前直接被拦截；只读模式仅放行 `resources/list`、`resources/templates/list` 与 `resources/read`，拦截 `resources/subscribe`、`resources/unsubscribe` 等其余 `resources/*` 方法。
- 精选目录连接器的上游地址与认证配置在连接时快照锁定；自定义（BYO）连接器隔离于独占 `byo-` 命名空间，须显式确认信任并标记「自定义 / 未审核」，默认开启 `readOnly: true` 与 `allowResources: false`，拦截 3xx 重定向与元数据包 SSRF。
- 已知上游限制：即使关闭 `allowResources` 或在当前会话停用连接器，DSH 上游的 `mcp-resource-servers` 与 `mcp:<server>` 系统提示词仍可能列出已挂载连接器名称与服务端 `instructions`（所有实际 `resources/*` 与共享资源工具调用均已 fail-closed 拦截）。

删除连接器时，插件会删除本地凭据。如果服务商支持吊销令牌，插件也会尝试发起吊销请求。

## 一期限制

- 仅支持目录中的远程 Streamable HTTP MCP 服务。
- 本插件不单独提供每次工具调用审批弹窗，可结合 DSH 原生工具审批及本插件的「工具权限」与按会话开关使用。
- 启动时遇到瞬态网络故障、超时或 HTTP 5xx 会自动进行有限次指数退避重连；耗尽或永久错误请点「重新挂载」。
- 同名 MCP 服务的冲突提示仅在本插件挂载失败时显示。如果插件先挂载成功，随后手动配置的同名 MCP 客户端挂载失败，错误只会出现在 DSH 日志中。

## 开发

开发命令及测试说明见 [仓库 README](https://github.com/Looori/dsh-connector-hub#readme)。

## 许可

[MIT](LICENSE)
