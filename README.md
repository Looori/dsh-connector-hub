# dsh-connector-hub

DeepSeek Harness（DSH）的社区连接器插件：在 Plugins 页的「连接器」tab 中浏览精选目录，连接远程 MCP 服务，并将凭据保存在系统钥匙串（macOS 钥匙串、Windows 凭据管理器、Linux Secret Service）中。

> 这是社区插件，不是 DeepSeek 官方产品。

## 功能

- 内置 20 个连接器：Notion、Xmind（中国版）、高德地图、百度地图、腾讯文档、企查查、GitHub、Gitee、腾讯地图、航班管家、滴滴出行、万得股票数据、飞常准、腾讯会议、企业微信（消息）、快递100、同花顺 iFinD、腾讯微云、Canva 可画和扫描全能王。
- 支持 OAuth 授权码与设备授权、token 自动刷新，以及请求头或查询参数形式的 API Key；需要 Bearer 的服务会自动补前缀。
- 企查查和 GitHub 使用 OAuth；GitHub 固定为只读，并启用 repos、issues、pull_requests、context、copilot、users 工具集。已有 API Key 连接只有在明确应用目录更新并完成 OAuth 后才会迁移。
- 连接器挂载在 profile 根目录，添加后可由该 profile 的所有会话使用。
- 支持试连、重新挂载、停用／启用、更换凭据、删除、按连接器配置网关层只读保护与单个工具开关（在本地凭据网关过滤 `tools/list` 并拦截被禁用的 `tools/call`）、按连接器切换全量／按需加载工具（`DSH >=0.3.0` 通过 `load_tools` 按需加载，`0.2.x` 自动回退为全量加载），以及在对话输入栏按会话独立开关已启用的连接器。
- 普通配置在各 profile 间共享，Desktop 与 dsh web 可以协同使用。

## 安装

要求：

- macOS、Linux 或 Windows（Windows 自动按 ≤2 KiB 分片以兼容 2.5 KiB 凭据管理器上限；CI 覆盖 Linux 端到端与 Windows 单测/构建，macOS 为本地发版前验证；Windows/Linux 桌面交互式钥匙串仍待真机验收）；
- DeepSeek Harness `>=0.2.1-rc.5 <0.4.0`。

在 DSH 的 Plugins 页安装 `dsh-connector-hub`，然后打开「连接器」tab，在「发现」页选择服务并完成授权或填写 API Key。

也可以在终端装到指定 profile（把 `web` 换成你的 profile 名）：

```sh
dsh plugin --profile web add dsh-connector-hub
```

详细使用与安全说明见 npm 包文档（[简体中文](packages/connector-hub/README.zh-CN.md) · [English](packages/connector-hub/README.md)）。

## 数据与安全

- API Key 和 OAuth token 保存在系统钥匙串，service 为 `dsh-connector-hub`，account 为连接器 ID（超过 2 KiB 的凭据自动按带 SHA-256 校验的分片写入，兼容 Windows 凭据管理器 2.5 KiB 上限；小凭据保持单条目向后兼容）。
- 普通配置保存在 `$DSH_HOME/connector-hub/connectors.json`，按会话开关策略保存在 `$DSH_HOME/connector-hub/session-policies.json`，均不包含凭据。
- 上游地址只能来自内置或远程精选目录，界面和 Host 接口不接受用户提供的任意 URL。
- 本地凭据网关只监听 loopback，凭据不会进入 MCP 客户端配置。

## 一期限制

- 仅支持远程 Streamable HTTP MCP 服务。
- 不支持用户自行添加目录以外的连接器。
- 不提供工具调用审批流程；全局工具策略在「我的 → 工具权限」按连接器配置，连接器也可按会话开关。
- 启动时瞬态网络故障、超时或 HTTP 5xx 会执行有限次指数退避自动重连；耗尽或永久错误仍需手动「重新挂载」。
- 同名 MCP 服务冲突的专门提示只覆盖本插件挂载失败的情况；如果本插件先挂载成功、手动配置的同名服务随后失败，错误只会出现在 DSH 日志中。

## 开发

需要 Node.js 24 和 pnpm 11.5.2。

```bash
pnpm install --registry=https://registry.npmmirror.com
pnpm test
pnpm typecheck
pnpm build
pnpm catalog:build
```

自动端到端测试使用临时 `DSH_HOME`、本地模拟服务和进程内伪钥匙串，不访问真实用户配置、真实钥匙串或真实服务商。

## License

[MIT](LICENSE)
