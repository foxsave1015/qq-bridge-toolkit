# QQ Toolkit（中文）

把 QQ 账号接到你自己跑的对话模型上：入站是一个 OneBot 11 webhook，每个 QQ 会话对应一段对话，回复发回同一个
会话。模型侧默认是**任意 OpenAI 兼容端点**——本地的 llama.cpp / Ollama / vLLM / LM Studio，或者云端的 DeepSeek、
OpenAI 等，接入与模型完全解耦；`llm.api: "anthropic"` 另走 Anthropic Messages 协议，DeepSeek 的账号渠道
（`x-dsh-auth-token` 认证）就讲这个。仓库里另外提供一条可选路线：用 DeepSeek Harness 插件跑同一个网关
（`dsh-onebot-bridge/`）。

```
QQ 账号  <->  任意 OneBot 11 网关  <->  qq-bot/qq_relay.mjs  <->  OpenAI 兼容端点 / Anthropic Messages 端点
```

数据默认留在本机：模型端点、聊天记录、token 都在你自己的机器上——除非你把 `llm.baseURL` 写成云端地址，那时
对话文本会交给那个云端服务商，这是你自己要拍板的一步。

英文原文见 [README.md](README.md)；本文件与它同一套结构、同一套事实，多出的一节是"能做什么/不能做什么"。

## 状态，说实话

| 部件 | 状态 |
|---|---|
| `qq-bot/qq_relay.mjs` — 不依赖 Harness 的 relay | 可用；本仓库 16 个套件共 **1108 项离线检查**（脚本化模型服务 + 模拟网关），另有变异测试与断言强度审计；真号经 DeepSeek 账号渠道实测一次往返 796 ms |
| `dsh-onebot-bridge/` — Harness 插件 | 可用；`.bridge-test/harness.mjs` **56 项全过**，路由在运行中的 Harness 上确认过 |
| 网关接线（LuckyLilliaBot v9.0.13） | 已安装并配置；事件签名是对照网关自己的源码验证的 |
| **真实 QQ 账号的端到端** | **已实测一次**（2026-12-20，本机）：已登录的真号经本机安装的网关走 relay 到 DeepSeek 账号渠道再发回，私聊往返实测 796 ms。签名服务路线仍未走通——LuckyLilliaBot 登录个人 QQ 要的 Auth Token 是外部账号；这次用的是本机已有的另一款网关安装，上游已停更，能用但不保证明天还能用 |

到这一步为止的每一步都执行过、量过；签名服务那条路线的距离还在。

（这些数字由 `npm run test:counts` 实测后写入：该脚本重跑全部套件,任何文档中的数字与实测不符就让构建失败。中文文档此前停在项目最初几天的 24 项,正是这种漂移的实例。）

## 我能用它做什么 / 不能做什么

这些边界都是从已安装网关的源码里读出来的实测结论，不是推测。按它们决策，比按"QQ 机器人应该能干嘛"的直觉
省时间。

**能做**

- 收 QQ 私聊与群聊的文本消息，让任意 OpenAI 兼容端点回答，把答案发回同一会话（群聊默认带 `reply` 引用段）。
- 出站富消息：已实测网关 OneBot 11 的出站段类型接受
  `text, at, reply, face, mface, image, video, record, json, dice, rps, contact, shake, music, forward, node, file`。
  relay 目前会用的子集是 `text / at / face / image / reply`（模型用 `[at: …]`、`[face: …]`、`[image: …]`、
  `[sticker: …]`、`[reply]` 指令触发，见 `qq-bot/outbound.mjs`）。
- 每个会话保留有限历史（`historyMax`，默认 20 条），落盘在 `qq-bot/sessions/`，一个会话一个文件。
- 限制谁能跟你说话：`allowFrom` 为空时**所有人都被忽略**，日志会把被忽略的 id 打出来给你复制。
- 换模型不动接入层：改 `llm.baseURL` / `llm.model` 即可，本地与云端走同一条代码路径。

**不能做**

- **不能发 QQ 空间 / 说说 / 相册。** 网关的 OneBot 11 action 面里**没有**任何空间动作；那些方法只存在于网关
  插件内部，不是一等接口。要确认自己装的网关有什么，跑 `node scripts/probe-gateway-actions.mjs`——它读的是
  已安装网关自带的动作表，不在输出里的能力，诚实的答案就是"网关没暴露"。
- **不能替你想发图片这件事负责。** `image` 段的本地路径只在 `mediaRoots` 白名单下才被接受；模型被陌生 QQ
  用户牵着写出 `D:\…` 之类的路径会被拒绝并在日志里点名。URL 形式由 `allowImageUrls` 控制。
- **入站目前只处理有文本的消息。** 图片、语音、文件等段会被识别并记录段类型，但不会进模型（日志里写
  `segments: image; text-only for now`）。
- **relay 没有工具执行能力**：一条 QQ 消息最多产生一条聊天回复。这是刻意设计的。
  `dsh-onebot-bridge` 路线性质不同——Harness 会话可以有 shell 和文件工具，那等于远程代码执行：
  `workspacePath` 必须是可随便写的暂存目录，`allowFrom` 只放自己的 id。
- **不能登录个人 QQ 而不提供签名服务 Auth Token。** `direct` 与 `native` 两种模式都要它，来自网关自己的签名
  服务（`cf` 线路是 `auth.luckylillia.com`，`china` 线路是 `llbot.wumiao.wang`）。本仓库里没有任何东西可以替代它。
  拿不到就走 LuckyLilliaBot 内置的官方号适配器（`docs/qq-setup.md` 第 6 步），代价是 Satori 端口 5600 而不是
  OneBot 11。relay 现在带 Satori 适配器（`"platform": "satori"`），它的离线套件是 32 项检查，但没对真实
  Satori 服务器跑过——那条路线是契约验证，不是服务验证。
- **不能靠本仓库拿到网关。** 这里没有 QQ 客户端、没有协议实现、没有签名服务。

## 目录结构

```
qq-bot/                relay：webhook 入、模型调用、send_msg 出（不启动任何 Harness 会话）
dsh-onebot-bridge/     做同样的事、但走 Harness 会话的插件                [link-installed]
dsh-code-toolkit/      repo-map / change-review skills                   [link-installed]
scripts/               install-llbot.ps1、set-ob11-token.mjs、qq-stack.ps1、probe-gateway-actions.mjs、
                       gateway-dialect.mjs（识别你对接的是哪家 OneBot 11 网关）
tests/                 relay 测试、bundle 检查、探针、网关方言
.bridge-test/          bridge 的自包含测试台（模拟网关）
docs/                  qq-setup.md（通用手册）、findings.md（可移植证据）、releases.md（发布包）
vendor/                第三方网关，由 scripts/install-llbot.ps1 创建，不提交
```

三个 `[link-installed]` 目录被 Harness profile 用绝对路径 `link:` 引用，**不能改名也不能移动**，否则要重新
link 并重启 Harness。见 [CONTRIBUTING.md](CONTRIBUTING.md)。

另有一份 `docs/handoff.md` 是**这台机器的操作日志**（中文，含本机路径、端口、用户名）。它不进发布包，也不是
可移植指南——要指南请看 `docs/qq-setup.md`。

## 前置要求

- Node.js ≥ 22.13（relay 只用内置的 `fetch`、`node:crypto`、`node:http`）。`node` 不在 `PATH` 时，把
  `scripts/local.example.ps1` 复制成 `scripts/local.ps1` 并设 `NODE_BIN`；`local.ps1` 已被 gitignore，本机路径
  不会进仓库。
- 一个 OpenAI 兼容端点。实测过的是本地的 `http://127.0.0.1:8080/v1`；云端只是换个 `baseURL` 加一个 key
  （`llm.apiKey` 或 `llm.apiKeyEnv` 指向的环境变量）。Anthropic Messages 端点设 `llm.api: "anthropic"`——
  DeepSeek 账号渠道（`https://api.deepseek.com/anthropic`，`x-dsh-auth-token` 头）已实测打通，配置见
  `docs/qq-setup.md` 第 2 步。
- 一个 OneBot 11 网关。截至 2026-12，还在发版的只剩 **LuckyLilliaBot**（原 LLOneBot）：NapCat 已停
  （2026-11-12），SnowLuma 在腾讯律师函后转私（2026-11-09），SnowCat 上线三天后归档——证据与细节见
  [docs/findings.md](docs/findings.md)。停更不等于立刻不能用：状态表里那次真号往返，走的就是本机早先
  装好的 NapCat。能用一天算一天，别指望它长期活着。
- 走 Harness 路线还需要：DeepSeek Harness Desktop 或 CLI，以及一个你能改的 profile。

## 快速开始

```sh
# 1. 安装网关（下载 + 对 GitHub 报告的 digest 做 SHA-256 校验；什么都不启动）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-llbot.ps1

# 2. 配置 relay：模型 id、提示词、白名单
cp qq-bot/relay.config.example.json qq-bot/relay.config.json   # 然后编辑

# 3. 启动两侧
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 start

# 4. 给网关和 relay 同一个 token（读 ONEBOT_TOKEN / .env 候选列表，绝不打印值）
node scripts/set-ob11-token.mjs

# 5. 在 http://127.0.0.1:3080 登录 QQ 账号   <- 需要签名服务 Auth Token
```

`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 status` 会列出端口状态和这套栈吃多少
内存。QQ 账号登录之前，网关的 OneBot 11 HTTP 服务是刻意关着的。

懒人不想记命令：lite 包根目录有 `setup.ps1`（Windows）/ `setup.sh`（Linux、macOS），检查 Node、生成配置、
装网关（仅 Windows）、然后前台起 relay。

## 发布包与容器

| 形态 | 内容 | 说明 |
|---|---|---|
| `qq-bridge-toolkit-<version>-lite.zip` | 只有跑 relay 需要的东西 + `setup.ps1`/`setup.sh`/`SETUP.md` | 给"只想把 QQ 接到我的模型"的人 |
| `qq-bridge-toolkit-<version>-full.zip` | 仓库全量（同样的排除规则） | 给要读源码、跑测试的人 |
| `Dockerfile` + `docker-compose.example.yml` | relay 单进程容器 + relay/网关 两服务示例 | 容器里**不能**写 `127.0.0.1`，要用服务名 |

两个包的差别、排除清单、SHA-256 校验方式和升级步骤都在 [docs/releases.md](docs/releases.md)。构建命令是
`node scripts/build-release.mjs`（纯 Node，无依赖），它对 `vendor/`、`node_modules/`、真实
`relay.config.json`、`.env`、`sessions/`、`docs/handoff.md` 做断言，命中就非 0 退出。

## 配置

| 文件 | 用途 |
|---|---|
| `qq-bot/relay.config.json` | 监听地址/端口、网关 URL、`allowFrom`、模型端点与 id、`systemPrompt`、回复长度上限。已 gitignore，仓库里只保留 example。 |
| `ONEBOT_TOKEN`（环境变量）或某个 `.env` 文件 | 那个共享密钥。按这个顺序找：`QQ_TOOLKIT_ENV`、配置里的 `envFile`、`qq-bot/.env`、`~/.env`、`~/.dsh/.env`——没装 DSH 框架的机器用前三条里任意一条就行。它既是 relay 发出的 bearer 值，也是网关给 webhook 体做 HMAC-SHA1 时用的 key。启动时这些文件里的所有变量也会灌进环境（真实环境永远优先，先出现的文件优先），所以 `DEEPSEEK_ACCOUNT_TOKEN` 这类模型凭据可以和它放同一个文件。绝不要放进会被提交的配置文件。 |
| `vendor/llbot/bin/llbot/data/instances/default/plugins.json` | 网关侧，由 `scripts/set-ob11-token.mjs` 写入。 |

入站接受两种鉴权形式，因为真实网关做法不同：`Authorization: Bearer <token>`，以及
`X-Signature: sha1=<对原始 body 的 HMAC-SHA1>`——**后者是 LuckyLilliaBot / LLOneBot 实际上报 webhook 的形式，
它不带任何 Authorization 头**。两种比较都是常数时间的。

## 测试

```sh
node .bridge-test/harness.mjs    # 56 项：两种鉴权、体积上限、白名单、按会话分桶、忙队列、回复形状、截断、data.text 段、错误回合短告警、未设预设的启动提醒
node tests/relay_test.mjs        # 142 项：同样的护栏，外加脚本化模型服务下的完整往返与重试策略
node tests/relay_test.mjs --real # 额外对配置的 real model 做一次真实中文往返（需要能连上的端点）
node tests/relay_handshake.mjs   # 向正在运行的 relay 投递一个真实签名的 OneBot 11 事件
python tests/bundle_check.py dsh-onebot-bridge
```

前两条默认离线：harness 用模拟网关，`relay_test.mjs` 用脚本化的模型服务，CI 里就跑它们。只有 `--real` 需要
一个真的 OpenAI 兼容端点（本机是 `http://127.0.0.1:8080/v1`），它会打印实测延迟。

## 安全模型

每一条都是默认失败关闭，而不是靠你去配置：

- 环境里没有 token ⇒ 入站路由回答 `503`。
- `allowFrom` 为空 ⇒ 所有发送者被忽略，且日志里打出被忽略的 id 供你复制。
- 回复按 `maxReplyChars` 截断；请求体按 `maxBodyBytes`（默认 64 KiB）截断。
- 网关监听绑定在 `127.0.0.1`；这里没有任何东西会开公网端口（容器里要显式改成 `0.0.0.0`，见 Dockerfile 注释）。
- relay **没有工具执行**：一条 QQ 消息只能产生一条聊天回复。这是刻意的。
- bridge 路线性质不同——Harness 会话可以有 shell 和文件工具。把它当远程代码执行看待：`workspacePath` 用暂存
  目录，`allowFrom` 只放自己的 id。

## 风险与合规

用第三方客户端做 QQ 自动化违反腾讯的服务条款。这样用的账号可能被限制或封禁；跑小号，不要跑主号。让这一切成为
可能的上游项目，正是因为这种压力而被关停或转入地下。

本仓库不含 QQ 客户端、不含协议实现、不含签名服务。它连的是你自己安装的网关，受该网关自己的许可约束
（LuckyLilliaBot 是 GPL-2.0，源码可供非商业用途；请读它的条款）。`scripts/install-llbot.ps1` 会校验下载是否与
GitHub 为该 release asset 报告的 digest 一致——那是损坏/篡改检查，不是作者身份的背书，而且 Desktop 二进制没有
代码签名。

## 许可

MIT，见 [LICENSE](LICENSE)。它只覆盖本仓库里的代码。
