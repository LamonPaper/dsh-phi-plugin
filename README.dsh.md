# phi-plugin-dsh —— 在 DeepSeek Harness 里运行 phi-plugin

本目录是 [Catrong/phi-plugin](https://github.com/Catrong/phi-plugin)（Phigros 全能助手）的 **DSH 移植版**：
业务逻辑、指令、`.art` 模板与美术资源全部沿用上游源码，只在「平台适配层」新增了一个 DSH 适配器，
让原本面向 Yunzai / Koishi 的插件可以直接跑在 DeepSeek Harness 里，并通过工具 `phi_plugin` 对话调用。

- 上游版本：`phi-plugin` v1.0.2（运行期自检显示 v1.0.3，取自上游 `components/Version.js`）
- 曲库数据：2026-12-26 同步自上游 `Catrong/phi-plugin` main（提交 `71163c1 优化显示`），共 332 首曲目，新增 5 首（OMG / STARGAZERS / Written Lines / Pierrot Fixer / Never Say Goodbye）
- 上游作者：Catrong 及 phi-plugin 贡献者
- 许可证：与上游一致 —— `package.json` 声明 **ISC**，随仓库附带的 `LICENSE` 文件为 **GPL-3.0**
  （上游本身即同时存在这两种声明，本移植版未做改动，以保持一致）

## 安装

### 方式一：Release 安装包（推荐）

从 [Releases](https://github.com/LamonPaper/dsh-phi-plugin/releases) 下载 `phi-plugin-dsh-*.tgz`，然后在 DSH 里装这个文件：

```powershell
# 在 DSH 会话里（或用插件管理 GUI）
plugin_manager install_bundle  target: "C:\Users\<你>\Downloads\phi-plugin-dsh-1.0.3-dsh.3.tgz"
```

装完条目 id 是 `include:phi-plugin-dsh`；运行依赖（`art-template`、`chokidar`、`puppeteer-core` 等 40+ 个包）由 pnpm 自动装齐。
首次运行会在插件目录下建 `temp/`、`data/`、`config/config/`，缺的曲绘按 `onLinePhiIllUrl` 走镜像在线下载。

### 方式二：从源码目录安装（开发/调试用）

```powershell
plugin_manager install_bundle  target: "<仓库路径>\phi-plugin-dsh"
```

安装后条目 id 为 `include:phi-plugin-dsh`，启用/停用都用这个 id；命令行安装同 id 用 `plugin_manager set_plugin`。

## 使用

模型/用户在会话中通过工具 `phi_plugin` 调用，`text` 传整条指令：

```
phi_plugin({ text: "#phi song Stasis" })
phi_plugin({ text: "#b19" })                 // 省略命令头会自动补成 "#phi b19"
phi_plugin({ text: "#phi ranklist", userId: "alice" })
```

- `userId`：虚拟用户 ID，用于存档绑定、别名、设置等按用户存储的数据；省略则按会话区分。
- `groupId`：虚拟群 ID，默认 `dsh-room`（群聊语义），猜曲绘 / 猜字母 / 猜RKS 等群内玩法需要它；
  传空字符串 `""` 则按私聊处理。
- 返回：文本 + 渲染好的图片（成绩图 / 信息图 / 帮助图），图片以 DSH 附件形式直接展示。
- 绑定存档：`#phi bind qrcode` 扫码，或 `#phi bind <sessionToken>`；查分类指令未绑定时会返回上游原文提示。

## 指令前缀与 @ 触发

插件本身三种前缀都认：`#phi …`、`/phi …`、`＃phi …`；省略命令头的写法（`#b19`、`/song Stasis`）会自动补成 `#phi …`。

QQ 群里的桥接支持这几种写法（都带 `#` / `/` 前缀，语义唯一，不会抢走普通聊天）：

```
#phi b19        /phi b19        /b19        #b19
/update                                    # update（= #phi update，更新成绩）
/song Stasis                               （= #phi song Stasis）
/help                                      （= #phi help）
```

另外，**只 @ 机器人**（消息里带 @我 的 at 段）也可以省掉前缀：

```
@机器人 b19            → #phi b19
@机器人 song Stasis    → #phi song Stasis
@机器人#phi b30        → #phi b30
```

要求 @ 后面第一个词是已知子命令（`b19`/`song`/`help`/`score`…），否则当普通聊天放行，不会被吞。**不带任何前缀的裸词（例如单独一句 `song`）也不会被抢**。两条指令挨太近时会排队等冷却结束再执行，不会静默丢弃。猜曲绘/猜字母进行中时，不加前缀的普通消息会被当成答案转给插件，游戏结束后立即恢复普通聊天。

## 给 QQ 群用：桥接直连接口

插件自带一个 HTTP 接口，供 [qq-bridge](https://github.com/) 之类的宿主在「不经过模型」的情况下直接执行指令：

- 地址：`http://<DSH 地址>:<端口>/phi-bridge`（路径可用 `bridgePath` 改，默认 `/phi-bridge`）
- 鉴权：请求头 `x-phi-token`。令牌优先取插件配置 `bridgeToken`，否则自动生成并写入 `data/bridge-token.txt`（48 位十六进制）。
- 请求：`POST`，JSON `{ "text": "#phi song Stasis", "userId": "123456", "groupId": "1011106114", "userName": "群友", "admin": false }`
- 响应：`{ "ok": true, "handledBy": "phi-图鉴.song", "text": "...", "images": [{ "mediaType": "image/jpeg", "base64": "..." }] }`

`admin` 决定 `isMaster`（`#phi ban` / `#phi 设置` 这类管理员指令需要它），桥接应只在 ownerQQ 的消息上置 `true`。

桥接侧的用法见 `D:\qq-bridge-enhanced-v1.1.2\src\phi-plugin-bridge.js`：群里的 `#phi …` 由桥接直接 POST 到本接口，
再把文字和图片发回 QQ，模型完全不参与，省掉每次一条指令的模型往返。

## 与上游的差异（仅限宿主适配，功能与美术不变）

| 方面 | 上游（Yunzai / Koishi） | 本移植版（DSH） |
| --- | --- | --- |
| 平台层 | `components/platform/{yunzai,koishi}.js` | 新增 `components/platform/dsh.js`，在 `index.js` 里先 `setPlatformAdapter()` 再加载 `runtime.js` |
| 渲染 | `puppeteer` / `shotium` | `puppeteer-core` 驱动本机 Edge/Chrome（`Config.chromiumPath` 可覆盖，默认自动探测） |
| 曲绘包 | `#phi downill` 拉取约 4.7GB 的 `phi-plugin-ill` 仓库 | 不下载整包：`getInfo.getill()` 缺图时改用在线曲绘，渲染前由 `prefetchRenderImages()`（不限嵌套层级、按魔数校验图片）并发限流下载并缓存到 `temp/remote/`；镜像 404/429 时回退到 GitHub raw（gh-proxy / 直连） |
| 自更新 | `git pull` + 重启 | `#phi 更新`、`#phi 更新曲绘` 直接给出说明（由 DSH 插件管理负责更新） |
| 定时任务 | 由宿主调度 `aliasProposal` 同步任务 | 宿主不调度；需要时手动执行相关指令 |
| 缓存 / Redis | 宿主自带 redis | `FileRedis`（内存 Redis + 写入 `data/dsh/redis.json`），插件重载不丢状态 |
| 消息往返 | 双向长连接、可等待用户追问 | 工具调用即一次往返；多曲重名等需要追问的指令会在结果里提示「等待你继续回复」，再发一条指令选择即可 |

其余部分（`apps/`、`model/`、`resources/html/*.art`、`resources/themes` 等）均为上游原文件，
因此渲染出的 B19 / 查分 / 图鉴 / 猜曲绘 / 排行榜等图片与上游完全一致。

## 目录速览

```
index.js                  DSH 入口：适配器注入、指令分发、phi_plugin 工具
index.upstream.js         上游原始入口（Koishi / Yunzai 用），保留备查
components/platform/dsh.js DSH 平台适配器 + DshRenderer（Edge 截图）+ 在线曲绘缓存
runtime.js               上游运行时：初始化数据、加载 apps/
apps/ model/ lib/        上游业务逻辑（未改动，个别文件加了 DSH 守卫）
resources/               上游模板、主题、曲目数据、字体等美术资源
temp/                    渲染临时 HTML 与远程曲绘缓存（运行期生成）
```

## 数据与持久化

- 存档与绑定：`data/saveData/<sessionToken>/`、`data/pluginData/<用户>.json`，与上游一致，插件重载后仍然有效。
- 宿主缓存：DSH 没有常驻 Redis，适配器用 `FileRedis`（`MemoryRedis` + 落盘）把缓存写到 `data/dsh/redis.json`。
- 曲绘缓存：`temp/remote/<sha1>.<ext>`，渲染 HTML 与临时页面在 `temp/html/`。
- 配置：`config/config/*.yaml`（`#phi 设置` 面板改的就是这里）。

## 已验证

未绑定即可用：`#phi help`、`#phi 设置`、`#phi song`、`#phi ill`、`#phi chart`、`#phi rand`、`#phi jrrp`、
`#phi sign`、`#phi theme`、`#phi search`、`#phi tips`、`#phi tk help`、`#phi bind qrcode`、`#phi guess`（群聊语义）、
`#phi 更新`、`#phi market`。

绑定 sessionToken 后可用（已用一个真实账号验证）：`#phi bind <token>` 绑定成功回执与成绩概览、
`#phi info`（玩家总览 + RKS/DATA 曲线）、`#phi b19` / `#phi rks`（33 首成绩 + OVER FLOW + B30 数据分析雷达图与等效 RKS 直方图）、
`#phi score <曲名>`（单曲各难度成绩 + 历史记录）。

`#phi ranklist` 在 `dsh-room` 里只统计到本账号（群里没有其他成员），所以显示 `NO INFO`；真实群里会正常出排行。

### 全量巡检（51 条指令）

`_scratch/phi-audit2.mjs` 会把常见指令跑一遍并记录耗时/出图/文本。最近一次结果（51 条）：**15 条出图、34 条正确文本、2 条静默**，没有超过 15 秒的指令。
静默的两条是 `#phi get`、`#phi sug` 不带参数——上游就是直接返回空，补上参数即可。

- 出图：`help`、`设置`（需 `admin`）、`song`、`ill`、`chart`、`table <难度>`、`rand`、`randclg`、`search`、`jrrp`、`sign`、
  `market`、`chap`、`apihelp`、`guess`/`ans`；绑定存档后 `b19`/`rks`/`score`/`info`/`hisb30` 同样出图。
- 正确文本/提示：`theme <0-3>`、`tips`、`tk help`、`tkls`、`lstk`、`rankfind <rks>`、未绑定的查分提示、`更新`/`更新曲绘` 的 DSH 说明、
  `alias mine`/`mycmt`/`settag` 的绑定提示、`comment`/`com` 的格式提示、`#phi asdfgh` 这类无效指令静默（上游行为）。
- 需要前置条件：`ranklist` 需要 Bot 先绑定 phi-plugin-api（`#phi bind <查分ID>` 或 `#phi auth`）；
  `get <名次>`、`sug <难度>` 不带参数时上游就是静默返回，补参数即可。
- 管理员指令在群里由非管理员触发时，会明确回一句「这条是管理员指令嗷～」（上游是直接 `return false`，等于不说话）；
  owner 用 `admin: true` 调用 `#phi 设置` 仍会正常渲染设置面板。
- 慢但可用：`table <难度>`、`理论分表`、`hisb30` 首次计算要 10–50 秒，超过 30 秒的回复窗口后图片会经 `/outbox` 直播通道送达。

## 排障笔记

- **渲染偶发「截图返回为空」**：Edge 的 `user-data-dir` 是进程独占的，热重载后残留的浏览器进程会占着旧 profile，
  新实例被旧进程接管、CDP 连接立刻断掉，于是截到空图。现在每次启动都用全新的 profile 目录（`temp/puppeteer/<id>-<时间>-<随机>`），
  启动失败还会再换一个目录重试，截图失败会自动重启浏览器再试一次；一天前的旧 profile 会在启动时清理。
- **群里一直提示「请不要重复发起」**：上游只用 `ansList` 判断该群是否已有猜曲绘，个别收尾路径漏删会让这个群永久卡住。
  现在 `#phi ans` 会顺手清理残留状态，猜曲绘启动时发现「有答案表但游戏已结束」也会自愈。
- **`#phi …` 与 `/phi …` 都可用**：桥接把 `/`、`#`、全角 `＃／` 开头的 phi 指令都直接转给插件，不再占用模型回合。
  猜曲绘/猜字母的答案（不带命令头的普通消息）由桥接向插件查询会话状态后转发。
- **改完 `apps/` 或 `model/` 里的文件**：在插件管理里禁用再启用一次就会重新载入整个插件（入口、`runtime.js`、
  `apps/*.js`、`model/*.js` 都会重新求值）；只有 `components/platform/dsh.js` 这种被入口静态引入的模块偶尔需要
  重启 Host 才稳妥。改完先用一条指令验证，不要假设一定生效。
- **猜曲绘每猜一次都回「没有匹配到指令」**：上游 `guessIll.guess()` 猜错时已经发过消息，但返回值是 `false`（表示"没命中下一条规则"）。
  分发层只看返回值就会误判成未命中，再补一句兜底提示。现在除了返回值，还会比较这条指令的回复缓冲有没有增长——
  只要回过消息就算已处理；群里还有进行中的游戏时也不会再补兜底提示。
- **猜曲绘开局后收不到后续提示图**：提示图由开局那个处理函数每 `GuessTipCd` 秒（默认 15 秒）持续写入，
  HTTP 请求早就返回了。现在每次回答也会保持「直播通道」注册（`/outbox` 轮询），提示文字和提示图都会陆续推送到群里。
- **游戏结束后还在"读指令"、普通聊天被吞**：桥接原先用一个 6 分钟的本地窗口判断「这个群在玩猜曲」，
  猜中或超时结束后窗口不会立刻失效，群里每条普通消息都被当成答案转发。现在以插件的 `/state` 为准
  （游戏结束立刻恢复聊天），本地窗口只在插件暂时连不上时兜底；`/outbox` 也会在游戏结束时返回 `active=false` 让桥接停止轮询。
  「多曲选择」这类一次性等待上下文同样加了 5 分钟保质期，避免残留上下文把普通聊天一直当答案。
- **重载后所有指令秒回「等待超时」**：`model/render/picmodle.js` 导出的是 ESM 单例渲染池，
  卸载钩子一旦调用 `rendererPool.close()`，池子的 `shuttingDown` 会留在新实例正在用的同一个对象上，
  `acquire()` 立刻返回 `-1`。现在入口用 `beginSession(owner)` / `endSession(owner)` 接管会话：
  先收掉上一轮 owner 的浏览器，再以本次 `MODULE_TAG` 重开槽位；卸载时只结束自己的会话，不直接 `close()`。
- **同一进程里改完 `apps/`、`model/` 没生效**：`index.js` 里 `MODULE_TAG`/`BUILD_STAMP` 是随手写的标记，
  入口文件内容没变时 DSH 会沿用缓存的那份模块，`runtime.js?v=<旧 tag>` 也就一直命中缓存。动过业务文件后，
  顺手在 `index.js` 顶部改一下 `BUILD_STAMP`（或等 Host 重启）即可让整棵模块树重新求值。
- **`/state` 远程排障**：`/state` 的 `debug` 里带 `pool`（槽位/租借/等待）、`moduleTags`（本进程加载过几份入口）、
  `build` 和最近的插件日志环 `logs`（`createRingLogger` 记录，最多 200 条），排查渲染失败时先看这里。

- **`/update` 要等 25 秒才回「先绑定」**：上游 `update` 会先试在线 API，再回落到本地存档；
  没绑定过的用户在 API 那边查不到人，整个往返要 20 多秒（群里看起来就是没反应）。
  现在没有 `sessionToken` 的用户直接走「先绑定」提示（实测 4–40 ms），绑定用户仍然正常从 API 更新（约 6 秒 + 成绩图）。
- **`/update`、`/b19` 在群里没反应**：桥接原先只认 `#phi …` / `/phi …`，`/update` 这类写法根本不会转发。
  现在带 `#`、`/` 前缀且第一段是已知子命令时自动补成 `#phi …`；@ 机器人也可以省前缀；不带前缀的裸词仍然当聊天放行。
- **桥接每 5 分钟被计划任务重启一次（会丢消息）**：`QQBridgeWatchdog` 用 `CommandLine -match 'src\\bridge\.js'` 判断进程是否存活，
  而实际命令行是 `node  src/bridge.js`（正斜杠），匹配失败 → 判定「进程不在」→ 再起一个 → 端口被占 → 8 秒内退出 → 5 分钟后再来一轮。
  已把正则改成 `src[\\/]bridge\.js`，现在计划任务只在进程真的死了时才拉起。桥接自己的 `logs\watchdog.log` 里
  `alive after 8s=False` 连续出现就是这个问题。
- **`#phi help` 稳定慢 5–7 秒**：帮助页背景每次随机挑一张在线曲绘，GitHub raw 单张 2 MB 要 3.4 秒，每次都是新图所以永远命中不了缓存。
  把 `onLinePhiIllUrl` 换成镜像源后降到 1.8 秒（见下节第 8 条）。
- **群里「有时候不回」还可能来自 SnowLuma 上游**：桥接日志出现
  `⚠️ SnowLuma 上游不健康：…[Hook] 收不到 QQ 客户端的数据` 时，消息根本没到桥接，任何插件都收不到。
  这种要在 SnowLuma 的 `logs/snowluma-*.log` 里搜 `[Hook]`（`receive path stale` / `process enumeration timed out`），重启 SnowLuma 或 QQ 即可恢复。

## 性能：为什么以前慢，现在快

实测（本机 Edge 渲染，`_scratch/phi-timing.mjs` 走桥接接口测端到端）：

| 指令 | 优化前 | 优化后 |
| --- | --- | --- |
| `#phi song Stasis` | 2841 ms | ~530–800 ms |
| `#phi score Stasis` | ~8.8 s | ~950–2100 ms |
| `#phi b19` / `#phi rks` | 9.7 s | ~2.5–3.7 s |
| `#phi info` | 2.3 s | ~1.3 s |
| `#phi help` | 4979 ms | ~1.8 s |
| `#phi chart`（首次拉谱面图） | ~7 s | ~4–7 s（首次），再查走缓存 |
| 纯文本回复（`#phi list`、绑定提示） | ~600–1500 ms | ~5 ms |
| 5 条指令并发 | 串行排队 ~10 s | 总 4.07 s（两条渲染槽并行） |

做过的事：

1. **不再无条件等「静默」**：以前每条指令结束后都固定等 1.2–1.5 秒抓补发的图片。
   现在已经有图就直接返回；纯文本也直接返回；只有先发了「正在生成图片」这类占位提示时才继续等图。
2. **平台状态探测前置过滤**：桥接以前对**每条群消息**都去问一次插件的 `/state`（最长等 2 秒），
   聊天会有"慢半拍"的感觉。现在只有最近 10 分钟用过 phi 指令的会话才探测，结果还带 1.5 秒缓存。
3. **渲染器预热 + 不轻易关浏览器**：插件载入后在后台就把 Edge 拉起来；空闲关闭时间从 10 分钟放宽到 6 小时，
   避免隔一阵子第一条指令又要等 0.5–1 秒冷启动。
4. **页面加载不再等 `networkidle0`**：模板都是本地文件，直接等 `load`，字体改成带 1.5 秒上限的
   `document.fonts.ready`（不设上限时，某个字体缺失会让渲染槽位永远不归还，后续指令全部「等待超时」，这个坑踩过）。
5. **大图不再用质量 100 编码**：超过约 200 万像素的图按 92 / 88 编码，体积和编码时间接近腰斩，截图类内容肉眼无差。
6. **云存档同步加了 20 秒缓存**：查分指令每次都会把完整历史推给 API 再拉增量，活跃账号光这一步就要一两秒。
   连续查（b19 → rks → score）现在共享一次同步；打完歌过 20 秒再查就能看到新成绩。
7. **曲绘预取并行**：一张卡里有多张远程曲绘时同时下载，不再一个接一个。
8. **在线曲绘源换成快的镜像**：默认源是 GitHub raw，测下来一张 2 MB 曲绘要 3.4 秒；
   `onLinePhiIllUrl` 改成 4（`cnb.cool` 镜像）后只要 0.66 秒，`#phi help` 从 7.0 s 降到 1.8 s。
   该值在 `config/config/config.yaml`，也可以在 `#phi 设置` 面板里换（1=GitHub 2=Gitee 3=xtower 4=cnb）。
9. **渲染槽从 1 条加到 2 条**：以前所有出图指令共用一条槽位，两个人同时查就要排队，
   排队超过 10 秒（`waitingTimeout`）直接「等待超时」——群里看起来就是「不回应」。
   现在 `renderNum: 2`、`waitingTimeout: 20000`，并发 5 条指令总耗时从串行约 10 s 降到 4 s。

## 致谢

上游项目：<https://github.com/Catrong/phi-plugin>（ISC / GPL-3.0，见 `LICENSE`）。
本移植版仅新增 DSH 平台适配层，其余版权归上游作者所有。
