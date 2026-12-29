# Grok Build

[English](README.md) | [Русский](README.ru.md) | 中文

在 DeepSeek Harness 和 DeepSeek Desktop 里把 Grok Build 的模型暴露为 `cursor`
LLM 提供方，走官方 `@cursor/sdk` 和你自己的 API 密钥。
DSH 保留智能体循环、挂上的工具和它们的权限确认；
Cursor 是这条路由背后的模型运行时。

只有模型调用会离开应用：你发给任何提供方的会话记录和工具结果，
会原样送到 Cursor。Cursor 自己的智能体工具保持关闭，下面说到的
服务端网页搜索和抓取除外。

## 它做什么

启用时，Host 一侧会：

1. 解析 API 密钥：先用插件页面上保存的密钥，然后是 DSH 凭据里
   `refs:` 下的项，再然后是启动环境变量，名字由 `apiKeyEnv` 指定
   （默认 `CURSOR_API_KEY`），
2. 有密钥时从 Cursor 读取实时模型目录，并把它发布到插件页面，
   字段是 `liveCatalog` / `liveCatalogStatus`；拉取失败时 `liveCatalogError`
   带上原因，
3. 注册 `cursor` 路由及其模型发现，因此聊天里的选择器和
   设置 → 模型 → Grok Build 列出的是这个账号自己的模型。

没有密钥也能启动，这不是错误：目录里只剩一个后备模型 `default`
（`Cursor Default`）。第一回合会在任何请求到达 Cursor 之前以
`MISSING_CREDENTIAL` 停下，并说明密钥该放在哪里。

模型 id 是 Cursor 自己的。别名 `auto` 解析为 `default`，而 `auto-smart`
（Cursor Router）是单独的一条，需要 Cursor 的 `optimize_for` 参数；目录里有
`balanced` 时默认用它。

## 每个会话一个智能体

每个 DSH 会话得到一个 Cursor 智能体，后面的回合在它上面继续：只发送新的
会话记录，外加一条关于会话中途出现的工具的说明。出现下面的情况时，
智能体会被丢掉，并按完整记录重新建立：

- 模型或其参数变了，
- 记录和智能体已经见过的内容对不上，
- 会话闲置了 20 分钟（如果一次 DSH 工具调用还在等结果，则是 60 分钟）。
  正在进行的模型调用不算闲置，这个计时器不会取消它，
- 上一次运行失败了。

新智能体的第一条消息带上整份记录，所以很长的会话会再次为它的历史付费。
只要智能体还在，Cursor 会自己留着那份历史的副本。

Cursor 有时会交回更早一次调用的 id（重试的步骤会复用它），而 DSH 把重复的 id
当成协议违规，并拒绝打开会话（`PTC dispatch repeats subCallId`）。插件在把
id 交给 DSH 之前，会拿记录历史核对每一个：第一次使用保留 Cursor 的 id，重复的
加上 `-dupN` 后缀，工具结果按这个 id 对上。这次改名会出现在调试日志里，写的是
`renamed repeated tool call id`。

Cursor 通常要求模型先调用 `GetDynamicTools`，然后才能通过 `CallDynamicTool`
调用宿主工具。在长聊天中，Cursor 的自动压缩可能在这次查找之后重放最初的
提示词，而不是继续传递查找结果，于是模型不断重复工具发现，却从不调用 DSH
工具。因此第一条消息会内联当前宿主工具的紧凑参数签名，并要求模型直接调用
`CallDynamicTool`；会话中途新增的工具会在更新说明中带上自己的签名。如果同一个
提示词被重放两次，或者六轮工具请求都没有调用宿主工具，本回合会以错误结束，
而不是无限重发对话。要释放很长的历史，请新开聊天（如果当前安装提供
`/compact`，也可以压缩聊天）。

## 网页工具

Cursor 服务端的 **webSearch** 和 **webFetch** 默认打开。在这个模式下，插件不把
DSH 自己的 `web_search` / `web_fetch` 交给模型，因此只有一套网页实现在回答，
而且这些调用不会出现在 DSH 的会话记录里。

进程启动之前把 `DSH_CURSOR_WEB_TOOLS` 设为 `off`、`0`、`false` 或 `no`，就只会
传入 `tools: ["mcp"]`，并把 DSH 的 `web_search` / `web_fetch` 放回工具列表。
辅助模型调用——会话标题、压缩或类似用途发起的那些——在两种模式下都不会得到
Cursor 的网页工具。

这个标志在插件加载时读一次，每次 `Agent.create` 和 `Agent.resume` 都传入当前
列表。只有在重启前已经发送过的会话，它的第一条消息说明可能仍然是旧的。

## 在哪里找到它

**设置 → 模型 → Grok Build** 决定选择器显示哪些模型，每个聊天的模型选择器都把它们
列在 `cursor` 提供方下面。

**插件 → Grok Build** 放着设置卡片：API 密钥字段、模型允许列表
（界面上是 **Models shown in Desktop**），以及每个模型的上下文和速度。保存立即生效。
密钥字段只写不读，只显示这里是否存了密钥，因此 DSH 凭据或环境变量仍然可以
提供密钥。

保存之后，卡片在向 Cursor 核对密钥时显示 **“Loading model catalog…”**。如果
Cursor 拒绝请求，卡片会保留一条写明原因的明确错误（例如
`Invalid User API Key (HTTP 401)`），并且不会把 `Cursor Default` 后备模型当成
实时目录来展示。换掉密钥会丢掉缓存的目录，所以列表会立刻刷新，而不是等一分钟
后的重试。

上下文是 `max`、`min`，或目录提供的一档，例如 `300k`；账号用不上的那一档会降到
下一档更小的，被拒绝的 `Fast` 请求会降到该模型的普通速度。

## 配置

| 设置 | 默认 | 含义 |
| --- | --- | --- |
| `apiKeyEnv`（行配置） | `CURSOR_API_KEY` | 插件页面没有密钥时读取的凭据名和启动环境变量名。 |
| `context`（行配置） | `max` | 没有单独覆盖的每个模型的上下文档位：`max`、`min`，或提供的值，例如 `300k`。不认识的值会选最小的一档。 |
| `cwd`（行配置） | 会话目录 | 交给 Cursor 智能体的工作目录。 |
| `DSH_CURSOR_CONTEXT` | 未设置 | 覆盖整个进程的 `context` 行配置。 |
| `DSH_CURSOR_CWD` | 未设置 | 覆盖 `cwd` 和会话目录。 |
| `DSH_CURSOR_PREWARM` | 关 | `1`、`true`、`yes` 或 `on` 会在临时目录里为每个进程预热一次 SDK，这样第一次真正的回合会更快打开。 |
| `DSH_CURSOR_WEB_TOOLS` | 开 | `off`、`0`、`false` 或 `no` 改用 DSH 自己的网页工具。加载时读一次。 |
| `DSH_CURSOR_DEBUG` | 关 | 任何非空值都会为每个结束的回合向 stderr 和日志文件写一行 `turnSummary` JSON。`0` 也算打开。 |
| `DSH_CURSOR_DEBUG_FILE` | `~/.cursor-dsh-provider/debug.log` | 这份日志的绝对路径；相对路径或以 `~` 开头的路径会退回默认值，并给出一次警告。 |
| `DSH_CURSOR_COST` | 关 | 正好是 `1` 时，通过 `agent.getUsage()` 把 Cursor 的计费金额加进 `turnSummary`。需要 `DSH_CURSOR_DEBUG`。 |
| `DSH_CURSOR_RESUME` | 关 | 正好是 `1` 时，为每个会话存一个智能体 id，于是重启后可以续上，而不必重发记录。加载时读一次。 |
| `DSH_CURSOR_STATE_DIR` | `~/.cursor-dsh-provider/state` | 这些记录的绝对目录；相对路径会退回默认值。 |
| `DSH_CURSOR_RESUME_TTL_HOURS` | `24` | 一条续跑记录能用多久。 |

`turnSummary` 带有会话密钥的前缀、模型 id、智能体是否被复用以及原因、消息条数、
各个令牌桶及其来源是 `exact` 还是 `estimated`，还有回合时长。提示词、回复、
工具参数和密钥从不写入日志。

## 安装

从 DSH 的插件页面、插件索引安装，或作为依赖 `cursor-dsh-provider` 安装
（npm，或 `git+https://github.com/tyapinalexandr/cursor-dsh-provider.git`）。
仓库里带有构建好的 `lib/`，因此从 git 安装不需要构建步骤。

## 要求和副作用

- 从 [cursor.com/dashboard](https://cursor.com/dashboard) → **API Keys**
  取得 Cursor API 密钥：个人账号或服务账号。Team Admin 密钥不能用于 SDK。
- DSH `>=0.2.1-rc.5 <0.5.0-0`（`engines` 字段，已在 0.4.0-rc.2 上检查），以及本包的运行时依赖、随包附带的
  `@cursor/sdk` `1.6.1`。
- 这个 bundle 的补丁插入 `llm-cursor` 行。在配置档自己的 `cordis.patch.yml` 里
  覆盖这个 id 会替换整份 `config`，所以你想保留的每个字段都要重写一遍。
- 除了网页搜索和抓取，Cursor 的内置工具保持关闭。模型把 DSH 工具看成 MCP 工具，
  这些工具仍走 DSH 的权限确认。
- 插件创建 `~/.cursor-dsh-provider`，权限 `0700`；日志和续跑文件是 `0600`。
  调试日志在 5 MiB 时轮转到 `debug.log.1`，第一次写入出错之后，文件日志会保持
  关闭，直到重启。
- 续跑记录保存 Cursor 智能体 id 和记录指纹，从不保存提示词正文。最多保留 1024
  条，最旧的先丢掉，过期的每小时清一次。
- 打开智能体时，对速率限制、502/503/504 或被锁住的 SDK 存储会按有界退避重试：
  速率限制总共等待 180 秒，网关错误 30 秒，存储正忙 5 秒。
- 查询跑在你的 Cursor 账号上，所以每一回合都在那里计费。

## 限制

- 用量每个运行到达一次，是这次运行里所有模型调用的合计。服务端网页步骤之后，
  令牌桶会标成 `estimated`，每回合的开销校准会跳过，而不是从这组合计里去学。
- 在 Cursor 为该账号打开本地用量之前，`agent.getUsage()` 回答 403
  `feature_unavailable`，因此 `DSH_CURSOR_COST=1` 报告的是这个状态，而不是一个数字。
- Cursor 会自己批准它的网页调用：DSH 的权限和沙箱不适用，对话上下文可以在没有
  DSH 确认的情况下进入搜索词或 URL，抓到的页面可以注入指令，而且这次调用从不
  出现在记录里。智能体被重建时，结果就丢了。
- 新的智能体会重发整份记录，所以重建它的那一回合更贵，而且只要智能体还在，
  Cursor 会自己留着那份历史的副本。
- 没有 `DSH_CURSOR_RESUME=1` 时，重启会按记录重建；有了它，一条记录只在 TTL
  之内、并且模型、参数、系统提示和工具集仍然相符时才会复用。
- 空的允许列表会显示整个实时目录，但非空的允许列表仍然让没有密钥时的后备
  `default` 可以被选中。

## 许可

MIT。Copyright (c) 2026 tyapinalexandr。
