# 交接说明（QQ / B站 AI 工具）

> **本文件的绝对路径已脱敏**（2026-12-26，因为它跟踪在一个公开仓库里）。占位符含义：`<repo>` = 本仓 checkout 所在位置；`<root>` = 这堆项目所在的上级目录；`<toolchain>` = 便携工具链根目录（git / node / python / 7zip / ffmpeg 都在这儿，都不在 PATH）；`<ai-root>`、`<dsh-install>`、`<backup-dir>`、`<retro-checkout>`、`<old-gateway-checkout>` 按名字类推；`~` = 当前用户主目录。跑命令前先按自己机器上的实际路径替换。端口保留——它们全部绑 `127.0.0.1`，外部不可达，而且是这些实测记录的一部分。

初版生成于 2026-12-12 07:40，更新于 08:40，09:00 二次更新（方案改为 QQ 不走 DSH，见 §4B），**09:2x 三次更新：整个目录已按仓库标准重构并 `git init`（见 §0）**。带 ✅ 的是**在这一台机器上实测过**的（写清是谁跑的），带 ⚠ 的是未验证。这份文档是**本机操作日志**，不是通用手册；通用手册是 [qq-setup.md](qq-setup.md)，实测证据汇总在 [findings.md](findings.md)。

> ⚠ 本轮最重要的更正：旧文档里"仍活跃：`TomyJan/SnowLuma`"是**错的**。SnowLuma 上游已被腾讯律师函打下架，GitHub 上剩下的全是第三方镜像。**唯一仍在发版的 OneBot 11 端是 LuckyLilliaBot（原 LLOneBot）**，而本地 bridge 原来接不上它的上报格式——本轮已修好（见 §5）。

> ✅ 2026-12-26：**目录结构已重组，见 §8**。本文件里 §0 与 §7 写的 `<repo>` 现在是 `<repo>`；§0 那条"三个 bundle 目录名字和位置不能改"已按流程改掉并重指了 profile；§7 里"这个目录没有 git" 早已过时（本仓现在是 `github.com/foxsave1015/qq-bridge-toolkit` 的 checkout）。历史段落保持原样不改写。

---

## 0. 仓库重构（2026-12-12 09:2x）

✅ 现在 `<repo>` 是一个 git 仓库（`git` 在 `<toolchain>\git\cmd\git.exe`，不在 PATH），6 个提交：scaffolding / relay / bridge fix / toolkits / docs+scripts / tests。`.gitignore` 已验证挡住 `vendor/`、`node_modules/`、`qq-bot/sessions/`、`relay.config.json`、`.env`、`*.bak*`，跟踪 53 个文件。
⚠ **提交身份是我补的占位**（`qq-toolkit <qq-toolkit@users.noreply.github.com>`，仅 repo-local）。要换成你自己的：
`git config user.name "你的名字"; git config user.email "你@邮件"` 然后 `git rebase -x 'git commit --amend --reset-author --no-edit' --root`（还没 push，重写历史安全）。

目录变化（代码里的硬编码绝对路径已全部清掉，改成 `import.meta.url` / `$PSScriptRoot` / `DSH_HOME` / `NODE_BIN`）：
- `交接说明.md` → **`docs/handoff.md`**（本文件）
- `<old-gateway-checkout>`（LLBot 本体）→ **`vendor/llbot/`**（已搬迁并重启验证：3080 LISTEN、`plugins.json` 里 `http`/`http-post`/3200 配置完好；`data/plugins/.llbot-packages/last.json` 里还残留旧绝对路径，但那只是安装事件记录，不影响）
- `qq-bot/qq-stack.ps1` → **`scripts/qq-stack.ps1`**
- `<old-gateway-checkout>\set-ob11-token.mjs` → **`scripts/set-ob11-token.mjs`**（已重写为从仓库根推路径、relay 与网关两端配置自动对齐）
- 新增 **`scripts/install-llbot.ps1`**（下次重装/升级网关用，自带 digest 校验）、`README.md`、`LICENSE`(MIT)、`CHANGELOG.md`、`CONTRIBUTING.md`、`docs/qq-setup.md`、`docs/findings.md`、`package.json`、`qq-bot/relay.config.example.json`
- **三个 bundle 目录名字和位置不能改**：`~\.dsh\profiles\desktop\package.json` 里硬编码 `link:<repo>/dsh-onebot-bridge` 等三条，改了就断链，必须改 profile + 重启 Harness（= 杀掉我自己），所以本轮没动。
- 删了 `dsh-onebot-bridge/index.js.bak-1.2.0`（有 git 后不需要手工备份）。

常用命令现在是这样：
```
node .bridge-test/harness.mjs                     # 43 项
node tests/relay_test.mjs                         # 14 项（真本地模型）
node tests/relay_handshake.mjs                    # 真签名事件打进 relay
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 start|stop|status|logs
# (this box has no `pwsh` on PATH, only Windows PowerShell 5.1; on PowerShell 7 `pwsh -File` works too)
```

⚠ 本轮踩到两个 Windows 坑（已写进脚本注释，别再踩）：
1. `scripts/local.ps1` 必须存成 **UTF-8 with BOM**。里面是中文路径 `<toolchain>\node\...`，PowerShell 5.1 对无 BOM 的 UTF-8 按 ANSI 解码，`NODE_BIN` 直接变乱码 → `Test-Path` 失败 → 报 `node not found`。所以仓库里三个 bundle 的 JS 与脚本注释全用 ASCII，就是为这个。
2. `qq-stack.ps1 start` **不能接管道**（`| Out-String`、`| Select-Object`）。`Start-Process -RedirectStandardOutput` 会让子进程继承 stdout 句柄，外层管道会一直等到进程退出——我这边表现为"卡了 10 分钟"，其实三个进程全都起好了（用文件重定向复测：14 秒正常返回）。

⚠ 第三个同类坑（本轮新踩，方向正好相反）：**`~/.ssh/config` 必须是纯 ASCII、无 BOM**。用 `Add-Content -Encoding UTF8` 追加会在文件头写入 BOM，ssh 直接 `line 1: no argument after keyword "\357\273\277"` 终止。同一台机器上，PowerShell 里"带中文就用 BOM、给别的程序读就别带 BOM"要按消费者区分。

---

## 5C. GitHub 上传通道（本轮实测）

✅ 当场测的连通性（这台机器的网络对 GitHub 是**分路径可用**）：

| 目标 | 结果 |
|---|---|
| `api.github.com` | **200 可用**（整轮侦察都走它） |
| `raw.githubusercontent.com` / `codeload.github.com` / `objects.githubusercontent.com` | 可用（curl/Schannel；`Invoke-WebRequest` 的 .NET 栈对 objects 会 TLS 断） |
| `github.com` **HTTPS** | **被重置**：`curl: (56) Recv failure: Connection was reset`，19.7s，先后解析到 20.205.243.166 / 57.155.223.240 / 20.247.166.64 都一样 |
| `ssh.github.com:443` | **TCP 通** |
| `github.com:22` | TCP 通 |

⇒ `gh auth login --web`（设备码）必然失败——它要 POST `github.com/login/device/code`，撞死在上面那条被重置的路径上（两次尝试都失败：一次拿不到 code，一次 code _exchange 超时）。**别在这里重试 gh 网页登录。**

✅ 可用路线（已配好）：
- 专用密钥 `~\.ssh\qq_toolkit_ed25519`（ed25519，无口令，comment `qq-bridge-toolkit@local`），**没动你原有的 ssh 文件**
- `~/.ssh/config` 把 `Host github.com` 路由到 `HostName ssh.github.com` + `Port 443` + `IdentitiesOnly yes`
- 实测：`ssh -T git@github.com` → `git@ssh.github.com: Permission denied (publickey)` = **隧道通了，只差你在 GitHub 上加公钥**
- 公钥：`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIj2xBT5Zdd2n6/PGVtIFJ8rCrOJb5iruAAufVOQ2gpb qq-bridge-toolkit@local`
- 推送：`scripts/push-github.ps1 -Owner <你的登录名>`（会先自测身份，失败时告诉你缺哪一步；SSH 不能建仓库，所以要先在网页建**空**仓库 `qq-bridge-toolkit`，不要勾 README/license）

⚠ 未验证：加公钥之后的真实 push（等你操作）。

---

## 1. 这台机器上现在有什么

**我装的 bundle（profile，`Plugins` 页面可见，都可移除）**

| 包 | 版本 | 内容 | 状态 |
|---|---|---|---|
| `@local/dsh-code-toolkit` | 1.0.0 | skill `repo-map`、`change-review` + Python 脚本 | ✅ 已安装、脚本实测 |
| `@local/dsh-bilibili-toolkit` | 1.1.0 | skill `bili-read`、`bili-post` + `bili.py`/`bili_post.py` | ✅ 已安装、端到端实测 |
| `@local/dsh-onebot-bridge` | **1.2.0**（本轮从 1.1.0 改） | 入站路由 + 会话映射 + 回发 | ✅ 激活；40 项端到端检查本轮复跑全绿 |

源码都在 `<repo>\` 下，包是 **link 安装**（删目录=能力消失）。**`<repo>` 不是 git 仓库**（✅ 实测），所以没有历史可回退——见 §5 的回退说明。

**不是我装的**：`@local/context-editor`（源在 `<ai-root>\plugins-dsh\`，另一个会话 2026-12-06 14:01 装的，配置全空 ⇒ 不干预）、`dsh-thinking-zh`、`dsh-cost-meter`。

**QQ 本体**：QQ NT `9.9.38.55173`，`winget install Tencent.QQ.NT` 装的，winget 校验了安装包哈希，`<QQ 客户端 exe>`。**还没登录**。

**凭据**：`~\.dsh\.env` 里一行随机 `ONEBOT_TOKEN`（**两轮会话都没看到它的值**，文件 ACL 已收紧到仅当前用户）。要自己看：
`Select-String ~\.dsh\.env -Pattern '^ONEBOT_TOKEN='`

**改过的你的 profile 文件**（上一轮改的，本轮**没再动**）：`~\.dsh\profiles\desktop\cordis.patch.yml` 第 127–140 行是 `onebot-bridge` 块（`onebotUrl: 'http://127.0.0.1:3100'` = 模拟器、`path: /onebot`、`tokenEnv: ONEBOT_TOKEN`、`allowFrom: private:800001 / group:900001`、`workspacePath: '<repo>/qq-bot-workspace'`、`agentPreset: standard`）。回退=删掉 127–140 行。

**node 不在 PATH** ✅（本轮实测 `node` 报 CommandNotFound）。可用两处：
- `<dsh-install>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe` → **v24.21.0**（Harness 自带，本轮测试台就是用它跑的）
- `<toolchain>\node\node-v22.20.0-win-x64\node.exe` → **v22.20.0**

**测试台**：`<repo>\.bridge-test\harness.mjs`（OneBot 模拟服务 + **40** 检查）；`<repo>\qq-bot\qq_simulator.mjs`（无账号的"假 QQ"，`node qq-bot/qq_simulator.mjs <Harness端口> [group]`，固定监听 3100，自己从 `.env` 读 token 且不打印）；`<repo>\tests\`（`bundle_check.py` **要带参数**：`python tests/bundle_check.py <repo>\dsh-onebot-bridge`）。

---

## 2. 已经实测过的事实，别重新发现一遍

**B站接口**（上一轮本机实测，仍然有效）：弹幕 `comment.bilibili.com/{cid}.xml` 匿名可用、deflate 压缩、只给约 **1200 条**。评论未签名仅约 3 条热评（`sort=0` 与 `pn=2` 返回空），**WBI 签名后 20 条/页、可连续翻页**，楼中楼 `x/v2/reply/reply` 匿名+签名可读（实测一条 2331 回复）。两个签名 feed 端点可用性随 IP 浮动（一处 `-403`，另一处 `code 0`），代码两个都试。**字幕正文必须 SESSDATA**（匿名 `player/wbi/v2` 返回 0 条、`view` 的 `subtitle_url` 全空）。**签名被拒不报错误码**，而是 `code 0` + `data.v_voucher`。`x/space/wbi/arc/search` 单靠 wbi+新鲜 buvid3 会 `-412/-352`，高风控，未实现。`-352/-412` 后整个 IP/指纹连坐冷却 ⇒ 默认 `--sleep 1.5`。WBI 混淆表 64 项在 `bili.py`（来源 bilibili-API-collect 快照，该仓库 2026-01-28 因 B站律师函关停）。

**DSH 机制**（源码验证，仍然有效）：`@deepseek-ai/dsh-webhook` **未随 Desktop 打包**。MCP 做不了入站推送（DSH 是 MCP client）。`CreateAgentOptions.sessionId` **必填**、由调用方铸造。`ctx.webServer.register` 返回同步 disposer，只给 node http handler（**没有 WS upgrade**）；Desktop 的 webserver 端口**每次启动随机**。skill 正文改动免重装即生效；新增 skill 目录需要升版本重装（同版本安装是 no-op）。

**⚠ 网络：与旧文档不一致，需复核**。旧文档说"沙箱 shell 能出网、GitHub 完全通"。本轮 `pwsh` 的 `Invoke-RestMethod https://api.github.com/...` **全部失败**：`基础连接已经关闭: 接收时发生错误`（TLS 层，7 个仓库无一成功）。而 `web_fetch` 工具通道取 GitHub API / raw 全部成功。→ 结论：**外网走 `web_fetch`，不要走 shell**；旧结论"shell 能出网"至少现在不成立。

**GitHub 未认证 API 配额 60/小时/IP**，一次仓库元数据就 ~3.5KB JSON。别用它做批量侦察。

---

## 3. QQ 网关生态现状（本轮实测，全部 2026-12-12 当场取数）

| 项目 | 状态 | 实测依据 |
|---|---|---|
| `NapNeko/NapCatQQ` | ❌ 已结束（2026-11-12 清空仓库） | 上一轮实测 + 多个来源一致 |
| **SnowLuma 官方 `SnowLuma/SnowLuma`** | ❌ **不存在**：`api.github.com/repos/SnowLuma/SnowLuma` → **404**；文档站 `snowluma.github.io` → **GitHub Pages 404**（两条本轮实测） | 上游 2026-11-09 收到腾讯律师函转 private（[大佬说](https://locdd.com/t/topic/108094)、[LINUX DO](https://linux.do/t/topic/3146557) 转述公告，二手） |
| `TomyJan/SnowLuma` | ⚠ **第三方镜像，别用**：created=pushed=**2026-11-09**（当天之后没再动）、stars 694 但 **forks 1213**、`has_issues=false`、license `NOASSERTION`；release `v2.4.2` 正文只写 "Sync Official"，资产含 `SnowLuma-v2.4.2-win-x64.zip` 43MB、**110203 次下载**。镜像 owner 可上传任意同名资产，SHA-256 无法回溯到原作者 | ✅ 本轮 repo+releases API 取数 |
| 其它镜像 | `XingYunStar/snowluma`(178★, "上游已停止公开…v2.4.2 产物与 Docker 镜像")、`venti1112/snowluma`("上游已因律师函 private")、`zhx57/SnowLuma`("存档镜像")、`baixiangyuan/SnowLuma` | ✅ 本轮 search 取数。**全都是镜像**，不是上游 |
| `DandanLLab/SnowCatQQ`（号称接力 NapCat+SnowLuma） | ❌ **`archived=true`**，created 2026-11-11、pushed 停在 2026-11-14，348★ | ✅ 本轮 repo API |
| **`LuckyLilliaDev/LuckyLilliaBot`（原 LLOneBot，简称 LLBot）** | ✅ **唯一仍活跃的主流 OneBot 11 端**：4071★、pushed **2026-12-09**、V9.0.12（2026-12-05）、**GPL-2.0**、open issues 16。`api.github.com/repos/LLOneBot/LLOneBot` 会被 GitHub **重定向**到这个仓库（改名/迁移的硬证据） | ✅ 本轮 repo API + 官方文档 |
| `Derpyu520/qq-bridge` | ❌ `archived=true`（本轮 search 里 `archived: true`，与旧文档一致） | ✅ |

**LLBot 的 OneBot 11 接口形态**（✅ 本轮从官方文档 [luckylillia.com/guide/develop](https://luckylillia.com/guide/develop) 与 [guide/config](https://luckylillia.com/guide/config) 原文取回，不是凭记忆）：

- 需装插件 `@luckylillia-dev/plugin-onebot11`（会自动带上 `@luckylillia-dev/plugin-nt-protocol` 登录 QQ）。NTQQ 登录方式 `--ntqq-mode=direct|native`：`direct` 纯协议（要 `AUTH_TOKEN`，从 auth.luckylillia.com 拿）、**`native` 桥接官方 QQ 客户端**（`--ntqq-qq-path=<QQ.exe>`，正好能用你已装的 9.9.38）。
- 四种连接：HTTP 服务（默认 `127.0.0.1:3000`，含 `/_events` SSE）、正向 WS（默认 `127.0.0.1:3001`）、反向 WS、**HTTP POST 上报（webhook）**。
- **鉴权两种，别混**：
  - HTTP 服务 / 正向 WS：`Authorization: Bearer <Token>` 或 `?access_token=<Token>`，失败 403 / 关闭码 1008。
  - **HTTP 上报（webhook）：只带 `X-Self-ID: <机器人QQ号>` 和 `X-Signature: sha1=<对原始请求体的 HMAC-SHA1，key 就是那个 Token>`，完全没有 Authorization 头。**
- 命令行参数：`--onebot-http-host/--onebot-http-port/--onebot-http-token`、`--onebot-http-post-url/--onebot-http-post-token`、`--onebot-ws-*`、`--onebot-ws-reverse-url`；环境变量同名大写（`ONEBOT_HTTP_POST_URL` …）。WebUI 默认 `http://localhost:3080`；配置文件 `bin/llbot/data/config_<QQ号>.json`（登录前改 `default_config.json`）。**监听 `0.0.0.0` 必须设 Token，否则拒绝启动。**
- Docker 镜像在文档示例里写作 `linyuchen/llbot:latest`（⚠ 我**没有**核对过它的来源与内容，别盲拉）。

⚠ 全部未验证：LLBot 与 QQ NT `9.9.38.55173` 的兼容性、`native` 模式在你机器上能否注入、Desktop/CLI 安装包的来源与哈希。**没有下载过任何二进制。**

---

## 4. `aureth-labs/dsh-aurabot-qq` 是什么，跟本地 bridge 什么关系

✅ 本轮实测（repo API + releases + README + `src/onebot/client.js` + `cordis.patch.yml` 原文）：

- 真实存在且活跃：845★ / 153 forks / 67 open issues（比例正常，不像刷的），MIT，JavaScript，pushed 2026-12-08。latest release **v1.3.2（2026-12-02）**，**releases 里没有二进制资产**（`assets: []`）→ 它靠 `dsh plugin --profile desktop add github:aureth-labs/dsh-aurabot-qq` 从源码安装。changelog 带真实 issue/PR 编号（#675/#666/#654…）。
- 机制：DSH bundle patch + `src/host.js` 插件。**入站走"正向 WS 客户端"**（它拨出去连网关的 wsServers，`?access_token=`），HTTP 只用来调 action；有 60 秒 `message_id` 去重、2s→30s 退避重连、超时不重试（怕重复发）。**它不做 HTTP webhook 入站**。
- 它会往 profile 插 **6 个 agent preset**：`aurabot-private`（**带 tool-bash/tool-pwsh/tool-fs/tool-fs-search/tool-web**）、`aurabot-private-long`（再加 jobs+schedule）、`aurabot-social`（群聊/陌生人，**无本地工具**）、`aurabot-group-owner`（默认关，开了才有完整工具）、`aurabot-subagent`、`aurabot-autotelic`。人格走 `{{aurabot_persona}}` + `dsh-persona complete: true`（覆盖掉 DSH 默认系统提示词），compaction 阈值改成 0.25/0.05。
- 功能面：人格/心情/长期记忆/语音(TTS 多家)/唱歌/表情包/QQ 空间/B 站/桌宠/模块市场/面板。自带 `src/snowluma/`（检测启停 SnowLuma）—— **而 SnowLuma 已下架，这部分现在是死路**；README 的 QQ 徽章还指向已 404 的 `SnowLuma/SnowLuma`。
- 它自己承认的风险：「⚠️ 模块和插件在同一进程运行，能接触账号配置；安装时显示的能力只是声明，**不是沙箱**」。

**判定：替代关系，不是互补。** 它和本地 bridge 干的是同一件事（一个 QQ 私聊/群 ↔ 一个 DSH 会话），只是本地版只有 213 行、只做通路。

- 要"QQ 里有个活的、有记忆会发语音的人" → 用 aurabot，本地 bridge 退役（或留着当最小可用备份）。
- 要"我自己的 DSH 会话能收 QQ 消息、代码我能全读完" → 留本地 bridge，别引入 25MB 第三方插件 + 6 个 preset + 无沙箱模块系统。
- **别同时开**：两者会各自建会话、各自回同一条消息（语义重复，不是技术冲突）。

---

## 4B. 已定方案（你明确要求：QQ 不要走 DSH）

**污染源头已定位**：你的 profile `@local/context-editor` 在 `cordis.patch.yml:98-121` 用 `systemPromptAppend` 往每个 DSH 会话追加了「## Batching tool calls」「## Do not idle while a call runs」两段，加上 DSH 默认的编程助手身份与工具指南——这些全都会渗进 QQ 回复。（顺带：`systemPromptReplace` 为空、`dropTools: []`，所以这个 bundle 目前确实**在生效**，与旧交接说明里「配置全空⇒不干预」已经不一致。）aurabot 用 `dsh-persona complete: true` 绕开它，但那仍是 DSH 会话。

**方案：`<repo>/qq-bot/qq_relay.mjs`（本轮新写，独立 Node 进程，不 import 任何 DSH 包）**

```
LLBot HTTP 上报 --X-Signature--> qq_relay(127.0.0.1:3200/onebot) --> 本地 Strata /v1/chat/completions
                                        |                                   |
                                  allowFrom + 每 chat transcript      系统提示词 = relay.config.json
                                  (qq-bot/sessions/*.json)            里的 systemPrompt，仅此一条
                                        v
                                 Bearer send_msg --> LLBot 3000
```

没有 DSH 人设、没有工具指南、没有 shell 可达。

✅ 本轮实测（node v24.21.0，真本地模型）：
- `node tests/relay_test.mjs` → **14 项全绿，exit=0**。端到端 **505 ms / 516 ms**，回复 `早点睡，晚安啦`、`晚安啦，做个好梦！`；第二轮模型记得第一轮（transcript 真生效）。签名/allowFrom/GET/无鉴权四道关卡都按预期（伪造签名 401）。
- `http://127.0.0.1:8080/v1/models` 只挂着 **`qwen3.8-flash-next-custom-iq3-s`** 一个模型（profile 注释写明一次只服务一个，切换要重载引擎）。
- **必须 `reasoning_effort: "none"`**：不带该参数时 200 个 completion token 全部烧在 `reasoning_content`、`content` 为空；`chat_template_kwargs:{thinking:false}` 反而仍产出 753 字符推理，别用。带 `none` → 0 推理 token、1.4 s 出正文。
- 125B 引擎只有一份：relay 里所有模型调用走**全局串行队列**，QQ 与 DSH 会话并发会互相排队。
- 修掉的 Windows 坑：chat key 的 `:` 若保留进文件名，`private:111.json` 会被 NTFS 当**备用数据流**写入（资源管理器里看不见、没法备份），现 sanitize 成 `_`。

用法与配置：`qq-bot/relay.config.json`（`allowFrom`、`listenPort:3200`、`onebotUrl`、`systemPrompt`、`maxReplyChars:600`…）；自检 `node qq-bot/qq_relay.mjs --check`（✅ token 只打印 `<present>`，不泄露值）；启动 `node qq-bot/qq_relay.mjs`。

**接线比 bridge 更省事**：LLBot 只需 `--onebot-http-post-url=http://127.0.0.1:3200/onebot --onebot-http-post-token=<ONEBOT_TOKEN 同值> --onebot-http-host=127.0.0.1 --onebot-http-port=3000 --onebot-http-token=<同值>`。**relay 端口固定 3200，不受 DSH 每次随机 webserver 端口影响**（§6 原来的“固定 Harness 端口”步骤因此作废）。

**代价（说清）**：relay 后面没有 DSH 的工具/文件/shell，QQ 里它只会说话。要让它干活有两条：在 relay 里显式加白名单工具；或保留 §4/§5 的 DSH bridge 路线（v1.2.0 已修签名）只在主人私聊开、并接受提示词污染。⚠ 未验证：`native` 模式对 QQ NT 9.9.38 的注入、真小号往返、多模态（图片/语音）——relay 目前只处理 `type:"text"` 段。

## 5. 本轮改了什么（以及怎么回退）

**只动了 `<repo>` 下的自建文件，没动你的 profile、没动 `.env`、没安装/下载任何东西、没登录任何账号。**

本轮**新增**的三个文件（§4B 的方案本体）：`qq-bot/qq_relay.mjs`、`qq-bot/relay.config.json`、`tests/relay_test.mjs`。删掉这三个就等于回到 §4/§5 的 DSH 路线。

1. `dsh-onebot-bridge/index.js` —— 入站鉴权增加 webhook 签名通道。原因：本地 bridge 原来只认 `Authorization: Bearer`（旧 172–173 行），而**唯一活着的网关 LLBot 上报时不带 Authorization，只带 `X-Signature: sha1=<HMAC-SHA1(raw body, token)>`** ⇒ 直接接线会每条 401。改法：
   - `readJson` → `readRaw`（签名要覆盖原始字节，所以先读体再判定），JSON 解析与 400 分支后移；
   - 新增 `safeEqual()`（`timingSafeEqual`，不泄露长度）和 `signatureMatches()`（`createHmac('sha1', token)`，`X-Signature` 前缀非 `sha1=` 直接拒）；
   - handler：`!safeEqual(bearer, secret) && !signatureMatches(raw, req.headers['x-signature'], secret)` → 401。**503 / 405 / size cap / allowFrom / 出站 Bearer 全部不变**。
   - `package.json` 版本 `1.1.0 → 1.2.0`。
2. `.bridge-test/harness.mjs` —— `post()` 支持自定义 header；新增第 8 组 6 项检查（合法签名+无 Authorization → 200 且消息进会话；伪造签名 → 401；签名对应的字节不同 → 401；两个 header 都没有 → 401；Bearer 路径仍通）。
3. `README.md`、`cordis.patch.yml` 注释同步（写清 LLBot 参数名与两种鉴权）。
4. 备份：`dsh-onebot-bridge/index.js.bak-1.2.0`（= 当前版，SHA256 `4B445100D8C39B91704CA30E111033402502F749FB949192C94D57E4DA4FD61D`）。

⚠ **疏漏，记在这里**：`<repo>` 不是 git 仓库，改前**没有**给 v1.1.0 留备份。v1.1.0 的字节只留下哈希记录 `CEC4179E03DEB546E1002DC7FB0572F93988E3DBF86E9E8C7DE2ACFF1992B938`。**要退回 v1.1.0 的鉴权语义**：把 handler 那一行条件删成只保留 Bearer 比较即可（其余重构是等价的，只是把"先验 token 再读体"变成"先读体再验体"）。建议下一步给这个目录 `git init` 再动代码。

**本轮我自己跑出来的验证**：
- `node .bridge-test/harness.mjs` → **40 项全 ok，`ALL CHECKS PASSED`，exit=0**（用的 DSH 自带 node v24.21.0）；跑前先校验 `.bridge-test/index.js` 与插件 `index.js` **SHA256 逐字节相同**。
- `python tests/bundle_check.py <repo>\dsh-onebot-bridge` → `RESULT: OK`，显示 `version: 1.2.0`、`patch ok`。
- **当前运行中的 Harness 进程**探针：`GET http://127.0.0.1:50588/onebot` → **405**（路由在）；`POST`（无 auth、空体/`{}`）→ **503**（`ONEBOT_TOKEN` 不在该进程环境里）。故意没发 `post_type:"message"`，免得凭空白拉起 agent 会话。

---

## 5B. LLBot Desktop 实装记录（2026-12-12 09:2x，danger-full-access 下执行）

✅ **下载与校验**：源＝官方仓库 `releases/latest` → **v9.0.13**（published 2026-12-09），资产 `LuckyLillia-Desktop-win-x64.zip` 25,578,474 B。GitHub 报告 `digest=sha256:5cc2715badf9c52a7fa1494c64c453a7fe9e4e5e5d181a7e471d3b42e243b29d`，下载后本地 `Get-FileHash` **完全一致**，校验通过才解压。下载必须用 `curl.exe`（Schannel）：PowerShell 的 .NET 栈对 `objects.githubusercontent.com`（release 302 的目标）TLS 直接断，但 `api.github.com` 通。
⚠ `LuckyLillia.exe` 的 **Authenticode = NotSigned**（官方就这么发布）。核对证明的是"与 GitHub 上那个资产一致"，不是"作者签名可信"。
解压到 `vendor/llbot`（77.1 MB；最初装在 `<old-gateway-checkout>`，09:2x 已迁入项目目录并重启验证）；`bin/llbot/package.json` = `llonebot-dist@9.0.13`（author `linyuchen`）。**Desktop 的 Electron 壳没用也没启动**（本机无 WebView2），改跑 headless：`node <old-gateway-checkout>\bin\llbot\llbot.js --no-manager --webui-port 3080`，node 用 `<toolchain>\node\node-v22.20.0-win-x64\node.exe`。插件市场首次启动自动装：`@luckylillia-dev/plugin-nt-protocol@1.1.9`、`@luckylillia-dev/plugin-onebot11@1.2.0`（落 `bin/llbot/data/plugins/`）。

✅ **配置已打通**（token 全程不回显）：工具 `scripts/set-ob11-token.mjs` 从 `$DSH_HOME/.env` 读 `ONEBOT_TOKEN`（32 字符）写进 `bin/llbot/data/instances/default/plugins.json` 的两条 onebot11 连接：`http` → 127.0.0.1:3000，`http-post` → `http://127.0.0.1:3200/onebot`。

✅ **签名格式已从源码证实**（不再靠文档）：`data/plugins/@luckylillia-dev/plugin-onebot11/lib/index.js:9010-9020` ＝ `x-self-id: uin` + `createHmac("sha1", config.token).update(JSON.stringify(event))` + `headers["x-signature"]="sha1="+hex`，**不带 Authorization**。与 `qq_relay.signatureMatches()` 逐字节同构。

✅ **真签名握手已实测**（`node tests/relay_handshake.mjs`，用标准 OneBot 11 事件形状）：relay 回 `200 {}` → 模型答 `啥意思？签名通路是啥新玩法`（transcript 落 `qq-bot/sessions/private_800001.json`）→ 最后一步 `send_msg http://127.0.0.1:3000/send_msg failed (model already answered): fetch failed`，因为**未登录账号时 onebot11 的 `emitEvent` 被 `!this.activated` 挡住、3000 根本不监听**。

⛔ **唯一剩下的阻塞是外部账号门槛，我解决不了**：LLBot 登录个人 QQ（**`direct` 与 `native` 都要**）必须签名服务 Auth Token——这是 LLBot 进程自己打印的：`[W] qq-protocol [Sign] auth_token 未配置 请到 https://auth.luckylillia.com 获取`。官方 FAQ 同口径（`china` 线路在 llbot.wumiao.wang；也可写 `data/plugin-data/@luckylillia-dev+plugin-nt-protocol/auth_token.txt` 或环境变量 `AUTH_TOKEN`）。⚠ 有第三方教程称 2026-11 中旬起**已关闭新用户注册**，我无法验证（该站是 SPA，抓取只返回 `LuckyLillia Manager`）。**我上一轮说"native 模式不需要签名服务"是错的，在此更正。**

🔎 **本轮修掉的真 bug**：OneBot 11 的文本段是 `{type:"text",data:{text:"…"}}`，而 relay 与 bridge 原来都按 `part.text` 取值 ⇒ 接上真网关会**静默丢掉每一条文本消息**（我此前的 mock 沿用了错误形状所以没暴露）。两处都改成 `part.data?.text ?? part.text`；bridge 升 **v1.2.1**，harness 现 **43 项全绿**。

🧠 **内存红线（别再试探）**：`strata` 常驻 **48.3 GB**、显存 30.9/32.6 GB，空闲内存只剩 2.7–3.4 GB。headless LLBot+relay 合计约 0.16 GB 是安全的；**不要启动 Desktop 的 Electron 壳，也不要同时打开官方 QQ 客户端**——那会把空闲内存吃光并把模型换页。
管理脚本：`pwsh -File <repo>\scripts\qq-stack.ps1 start|stop|status|logs`（按命令行匹配进程，绝不误伤 `strata`；直接 `&` 调用会被执行策略挡住）。

⚠ **工具怪癖**：`batch_edit` 的成败报告出现过与实际相反的情况（§6 报 ok 实际未改、§7 报 FAIL 实际已改）——改完必须 grep 回读确认。

---

## 6. 待办（2026-12-12 09:3x 再排：只差登录这一步）

1. **拿 Auth Token**（唯一外部门槛）：注册 [auth.luckylillia.com](https://auth.luckylillia.com)（默认 `cf` 线路）或 [llbot.wumiao.wang](https://llbot.wumiao.wang)（`china` 线路）。若已不开放新用户注册 ⇒ 转官方机器人路线：LLBot 内置 `builtin:qq-official` **不需要 Auth Token**（官方 FAQ 明说），代价是要 QQ 开放平台 AppID/Secret、群聊被动回复有 5 分钟窗口，且对外协议是内置 **Satori:5600** 而不是 OneBot 11 ⇒ **relay 的 Satori 适配还没写**。
2. **填 token 并登录小号**：浏览器开 `http://127.0.0.1:3080`（首次让你设 WebUI 登录密码）→「NTQQ 协议」页粘贴 Auth Token → 选 `native` 桥接 `<QQ 客户端 exe>`（9.9.38.55173；官方 FAQ：要先**彻底退出后台残留的 QQ 进程**，检测不到就手填 exe 路径）或 `direct` 纯协议 → 扫码登录**小号**。登录成功那一刻 3000 才会监听。
3. **真小号往返**：`qq-stack.ps1 status` 看到 `onebot 3000: LISTEN` 后，从你的 QQ 给小号发一句话，relay 应回一句；然后把日志里 `ignored message from private:<真号>` 抄进 `qq-bot/relay.config.json` 的 `allowFrom`（现在里面还是测试号 `private:800001` / `group:900001`）。
4. 群同理（`group:<数字>`，群与会话一一对应已测）。
5. **git：已完成**（本轮 `git init` + 6 个提交，见 §0）。你只需要把提交身份换成自己的，再定是否 `git remote add` / 公开。**注意 README/CHANGELOG 里已经有你的绝对安装路径 `<repo>` 无关信息，但 `docs/handoff.md` 含本机路径与端口，公开前考虑把它剔除或改写**（`git ls-files` 里它在）。
6. 字幕正文需要你的 cookie：只给**文件路径**，绝不把 cookie 贴进对话（会进会话日志）。

---

## 7. 给新会话的提示词（整段复制）

> 接手 `<repo>` 的 QQ/B站 工具工作。先读 `docs/handoff.md`（就是这个目录的 operation log；通用手册 `docs/qq-setup.md`，实测证据 `docs/findings.md`），§2/§3/§4B/§5/§5B 的实测结论直接用，不要重新验证一遍。
> **方案已定：QQ 走 `qq-bot/qq_relay.mjs`（独立 Node 进程，直连本地 Strata `127.0.0.1:8080/v1`，不进 DSH 会话）**，原因是 DSH 系统提示词会污染聊天——污染源已定位在 profile 的 `context-editor` `systemPromptAppend`（`cordis.patch.yml:98-121`）+ DSH 默认助手人设与工具指南。relay 已实测：`node tests/relay_test.mjs` → 14 项全绿，真本地模型往返 ~0.5 秒，`reasoning_effort:"none"` 必带。
> 网关用 **LuckyLilliaBot v9.0.13**，**已装在 `<repo>/vendor/llbot`（不在 git 里）并跑 headless 模式**（下载已过 curl+SHA256 对 GitHub digest，完全一致；exe 未代码签名），`plugin-onebot11@1.2.0` 的 `http`(3000) 与 `http-post`(→ `http://127.0.0.1:3200/onebot`) 已配好，token 由 `scripts/set-ob11-token.mjs` 从 `$DSH_HOME/.env` 注入（**token 任何时候都不要打印**）。签名格式已从插件源码证实：`x-signature: sha1=<HMAC-SHA1(JSON体, token)>`，无 Authorization。**不要**碰 NapCat / SnowLuma（含 `TomyJan/SnowLuma` 等镜像）/ SnowCatQQ，全死或只剩镜像。
> **当前卡点**：LLBot 登录个人 QQ（`direct` 和 `native` 都要）需要签名服务 Auth Token（auth.luckylillia.com / llbot.wumiao.wang），这是外部账号门槛。没登录时 `onebot 3000: closed` 是正常现象。拿不到就转官方机器人路线（`builtin:qq-official`，不需 Auth Token，但要走 Satori:5600，relay 的 Satori 适配未写）。
> `node` 不在 PATH，用 `<toolchain>\node\node-v22.20.0-win-x64\node.exe`（LLBot 用）或 `<dsh-install>\...\node\bin\node.exe`（v24.21.0）。栈管理：`powershell -NoProfile -ExecutionPolicy Bypass -File <repo>/scripts/qq-stack.ps1 status`。**内存红线**：`strata` 常驻 48.3 GB、空闲只 2.7-3.4 GB，不要启 Electron 壳、不要同时开官方 QQ 客户端，否则会把模型换页。这个目录**没有 git**，改自建代码前先备份。
> 现在做三件事：① 确认我是否已经拿到并填入 Auth Token（看 `bin/llbot/data/plugin-data/@luckylillia-dev+plugin-nt-protocol/auth_token.txt` 是否存在），然后登录小号、等 `onebot 3000: LISTEN`；② 做一次**真小号往返**并把日志里的 `private:<真号>` 写进 `qq-bot/relay.config.json` 的 `allowFrom`（现在还是测试号 800001/900001）；③ relay 只处理文本段，要图片/语音先读 `qq_relay.mjs` 的 `textOf()`（注意 OneBot 11 的段是 `data.text`）再扩展。
> 规则：不要凭记忆写第三方项目的配置或下载 URL，先取权威来源（官方文档/仓库 raw）；不要用第三方镜像下载二进制而不做哈希核对——**SnowLuma 的 release 资产现在全是镜像上传的，不要下载**；改用户 profile 前说明改了哪几行怎么回退；所有"已验证"必须是你亲自跑出来的，做不到的部分明确标未验证。

---

## 8. 目录重组，并把 bilibili 的 link 改指真仓库（2026-12-26 07:1x）

把三个 GitHub 项目整理到 `<repo>`。定下的布局是 **`<repo>` 变成纯容器，三个仓并列**，各自保留 `.git` 和自己的 GitHub remote——没有合成 monorepo，三者的 CI 与发布流程互不相干，合并只会互相拖累：

```
<repo>\
  qq-bridge-toolkit\   ← 本仓（原来就是 <repo> 的根）
  bilibili-toolkit\    ← dsh-bilibili-toolkit（同步后是 1.6.6）
  model-x-ray\         ← 独立 CLI，不是 DSH bundle，跟 profile 无关
```

✅ 搬迁后实测，**同步上游之后重测了一遍**（数字变了，见下节；`git` = `<toolchain>\git\cmd\git.exe`，`node` = `<toolchain>\node\node-v22.20.0-win-x64\node.exe`，`python` = `<toolchain>\python\python.exe`，都不在 PATH）：

- 三仓 `git status` 全 clean，都在 `main`，`origin` 未变；
- 本仓 16 个 suite 加 `.bridge-test/harness.mjs` 全绿，`count-checks.mjs` 报 **1108 across 16 suites**，与 README / README.zh-CN / DISCLAIMER / docs/quality.md 引用的数字一致；mutation **53 applied / 53 killed（100%）**；
- bilibili 6 个 offline suite 全绿，`count-checks.py` 报 **326 tests across 6 suites**，`bundle_check.py` OK；
- model-x-ray `xray_test.mjs` **34 checks / 125 assertions, 0 failed**。

做了四件事：

1. **删掉 `dsh-bilibili-toolkit/`**——本仓里那份 v1.2.0 的未跟踪旧副本。删前逐文件哈希比对，确认它没有任何独一份内容（`index.js`、两个 skill 的 `SKILL.md`/脚本、locale 与真仓库完全一致；`bili_fake_net.py`、`bili_offline_test.py` 反倒是真仓库更新）。旧副本和 `tests/bili_*.py` 那 4 个文件没有直接删，移到 `<backup-dir>\` 了，确认无误后可清掉。
2. **profile 三条 `link:` 重指**：`@local/dsh-code-toolkit` 和 `@local/dsh-onebot-bridge` 指到 `<repo>/dsh-code-toolkit`、`<repo>/dsh-onebot-bridge`；`@local/dsh-bilibili-toolkit` 整个移除，改由 `dsh-bilibili-toolkit` link 到并列的 `<root>/bilibili-toolkit`。
3. **profile `cordis.patch.yml` 里 `onebot-bridge` 的 `workspacePath`** 跟着改成 `<repo>/qq-bot-workspace`。回退文件：`package.json.pre-reorg-20261226-071525.bak`、`cordis.patch.yml.pre-reorg-20261226-071525.bak`（profile 目录内）。`remove_bundle` 没有清掉用户给该 row 写的 config 块，`onebotUrl: 127.0.0.1:3100` 和 `allowFrom` 都还在——这点是查了才确认的，不是假设。
4. **修掉 bilibili 仓库一个真 bug**（细节写在它的 CHANGELOG）：`cordis.patch.yml` 插的 row 名是 `@local/dsh-bilibili-toolkit`，包名却是 `dsh-bilibili-toolkit`，npm / market / git 三条安装路由都会装上包却挂不到 row。而 `tests/bundle_check.py` 用 `manifest["name"] not in patch_text` 的**子串**判断守这件事——`dsh-bilibili-toolkit` 正好在 `@local/dsh-bilibili-toolkit` 里面，所以这条断言从来不可能失败。已改成精确比对插入的 row 名，并演示过它在旧文件上会红。

⚠ **一个必须记住的 DSH 细节**：`install_bundle` 返回 `application: applied` 之后，skill 并不会立刻进 catalog。两个 bundle 插同一个 row id（`bilibili-toolkit`）时，旧的会遮蔽新的；`remove_bundle` 掉旧的之后，还要对新 bundle 做一次 `enabled: false` → `true`，profile 才重新挂载那个 row。实测只有走完这一步，六个 skill 才出现——之前 `bili-read`/`bili-post` 之外什么都不见，一度像是装失败了。

### 8B. 同步上游（同日补做——第一轮我只对着本地缓存的 origin/main 说话）

第一轮汇报的"ahead 1、三仓 clean"是相对**本地 `origin/main` 快照**说的，那快照早就旧了。真实差距：bilibili
**落后 13 个提交**（1.6.1 → 1.6.6）、本仓**落后 8**（1.8.0 → 1.8.3）、model-x-ray**落后 7**。已 fetch + rebase，
两笔提交切成 PR 分支推上去了：bilibili `fix/bundle-row-name` → **PR #34，CI 四个 job 全绿后已 squash merge**
（远端 `main` 现在是 `393fd58`，本地已快进跟上）；本仓 `chore/sibling-layout` → **PR #32**，六个
`build-and-test` job 仍在跑，绿了才 merge。

- **SSH 连 github.com 在这台机器上不通**（`Host key verification failed`），而三条 remote 原来都是
  `git@github.com:` 形式。已全部改成 `https://github.com/foxsave1015/<仓库名>.git`，并设
  `git config --global credential.helper wincred`——PAT 存在 Windows 凭据管理器里（`cmdkey /list` 显示为
  `git:https://github.com`），不落 `.git/config`、不进命令行参数。要退回 SSH：改回 remote，再
  `cmdkey /delete:git:https://github.com` 把凭据清掉。
- ⚠ **我自己的一次失误**：为探连通性跑了 `fetch --depth=1`，它给 bilibili 写下 `.git/shallow`，仓库当场变成
  shallow。要是接着把这个只有一层祖先的 `FETCH_HEAD` rebase 上去，整条历史就被截掉了。已 `fetch --unshallow`
  补回，复核过：`.git/shallow` 不存在、`rev-list --count origin/main` = 37、`a71d963` 确为 `393dcf1` 的祖先。
- 冲突只有两仓的 CHANGELOG——我的 `[Unreleased]` 段和上游新增版本段抢同一个位置，按"Unreleased 在最上"解决；
  README / CONTRIBUTING / `.gitignore` / 根 `package.json` / 本文件都是自动合上的。
- 上游 1.8.3 把 `tests/llm_test.mjs` 加进了 `test` 串和 CI，本仓 suite 数 15 → 16；bilibili 测试数 299 → 326。
  所以文档里那句 "plus 326 Python tests in the separate bilibili-toolkit" 现在才真正对得上。
- 我修的那个 bilibili patch row 名 bug **上游到 1.6.6 依然没修**：`origin/main` 的 `cordis.patch.yml` 里还是
  `name: '@local/dsh-bilibili-toolkit'`，`tests/bundle_check.py` 也没动过。那笔改动不是重复劳动，值得单独发 PR。

代价，事先讲过的：改 profile 影响该 profile 的**所有**会话；`<repo>` 不再是任何仓库的根，历史会话里那个 working directory 现在按容器理解。

---

## 9. 接手另一台机器，收尾 face 链路（2026-12-26 晚间，操作机换了）

本轮是在**另一台机器**上接手（`C:\Users\<user>\Desktop\1` 这个容器目录，不是 `<root>\1`；`git`/`node` 这次都在 PATH 上，用系统的 `C:\Program Files\Git` 与 `C:\Program Files\nodejs`，上面那些 `<toolchain>` 绝对路径在这台机器上不存在）。E 盘也没有——§8 那套便携工具链没有跟过来。

### 9A. 接手时的状态

- 令牌身份核验过：`foxsave1015`（id 368109861，主邮箱已验证）。四仓 `main` 与远端**完全对齐**，ahead/behind 全 0，`.git/shallow` 都不存在（§8B 那条教训起效了）。
- 远端没有开着的 PR，四个仓库 `main` 最近一次 CI 都是 success；`qq-bridge-toolkit` 有一条 `chore/sibling-layout` 的 failure 记录，同名分支 10 分钟后重跑已绿。
- **唯一在途**的是本仓 12 个未提交改动 + 一个新文件 `tests/onebot11_test.mjs`——上一轮写到一半：face 链路修好了，测试也写了，但没跑过。

### 9B. 这批改动是什么

`[face: <id>]` 在出口整条链上消失：`outbound.mjs` 能解析，能力说明还把它承诺给模型，而 `toSegments()` 根本没有 `case 'face'`，于是 `default: break` 把它静默丢掉。修法是把能力说清楚而不是只补一个 case：

- `core/bus.mjs` 的 `CAPABILITIES` 加 `builtInFaces`，`PART_KINDS` 加 `face`，`fitToCapabilities` 对不声明 `builtInFaces` 的适配器直接拒收 face 分片。
- onebot11 声明 `true`（网关的 outbound switch 接受 `face`，`scripts/probe-gateway-actions.mjs` 是证据）；satori 与 telegram 声明 `false`——那两个面上没有任何字段能渲染 QQ 表情。
- `formatCapabilityNote` 的 `[face: …]` 与 `[reply]` 两行改成按适配器声明给：satori 声明 `quote:false`，原来却照样把 `[reply]` 承诺给模型。`qq_relay.mjs` 现在用 `activeAdapter.capabilities` 构造这份说明。
- face id 必须是非负整数，否则什么都不发（发 `NaN` 就是段落在网关变成 nothing 的方式）。`default: break` 全部换成点名报错的拒收。

### 9C. 我补的两处

1. `toSegments()` 的 `file` 分支不带文件名。测试断言要 `{ file, name }`，适配器只给了 `{ file }`。**我选择改代码不是改断言**：网关给接收方看的是文件标签，`outbound.mjs` 在解析阶段本来就推导了 basename，适配器是最后一个还在丢它的地方。
2. `tests/relay_test.mjs` 新增 4b（face 全链路往返）后，后面三个用例的出站序号没顺延：`sent[3]` 应是 `sent[2]`、群聊 `sent[2]` 应是 `sent[3]`、历史轮数 6 应是 8。这是上一轮没跑测试的直接后果——**多一轮对话就会挪动所有下游下标**，这个套件里还有 8 处 `settle(sent.length + 1)` 的相对写法，只有这三处用了绝对下标。

### 9D. 实测数字（本机重跑，不是继承 §8B 那组）

- 全量 `node scripts/count-checks.mjs`：**1136 checks across 17 suites**（onebot11 22、outbound 39、relay 144、telegram 182）；mutation **53 applied / 53 killed（100%）**；断言审计 **1083 parsed / 0 flagged**。
- 文档同步：README（封面总数、状态表两处、清单两条）、README.zh-CN（总数、relay 项数）、DISCLAIMER、docs/quality.md、ROADMAP 的 Next 与 Now、docs/gateways.md 的 telegram 行、`package.json` 版本 1.8.3 → 1.8.4、CHANGELOG 新增 `[1.8.4]`。历史段落（含本节 §8B 的 1108/16）按文档开头的约定保持原样不改写。

✅ **GitHub About 已同步（2026-12-26）**：PR #34 合入、v1.8.4 发布后，仓库简介改为 `1136 offline Node checks`，PATCH 后回读确认，CI 的 `--remote` 步骤核对通过。排障线索：该步骤曾不带 token 走无认证 API，runner 共享 IP 偶发限流时报 `--remote asked for the repository description and got none`（简介这项本身已经核对过，日志里能看到 `remote: description claims checked against 1136 checks and 53 mutants`）。本轮 PR #34 与 main 上各抖一次，`rerun-failed-jobs` 即绿。**根因已修**：CI 步骤现在注入工作流自带的只读令牌（`github.token`，随 job 过期，不是 secret），脚本改为三次尝试、对 403/429/5xx 指数退避，失败时报真实 HTTP 状态码而不是笼统的 "got none"（model-x-ray 同模板早已如此）。

