# Changelog

## 0.2.12 — 2027-01-01

- **卸载脚本也有同一个 desktop 写死的问题**：`uninstall.sh` / `uninstall.ps1` 省略 profile 时仍默认 `desktop`，`dsh web` 用户跑它删不到东西（或删错 profile）。现在与 `install.sh` / `install.ps1` 同一套自动挑选：只有一个 profile 就用它，`web` 与 `desktop` 并存则报错要求显式指定（`DSH_PROFILE=web` / `-Profile web`）
- `uninstall.sh` 剥挂载块的 `skip = 4` 多算了一行：安装脚本写的是「注释 + 3 行」，它会连带吃掉挂载行后面的下一行（`install.ps1` 那边是 3，正确）。现在两边都按注释 + 3 行剥，并把安装时加在它前面的那一个空行一并收走；两种安装器写的注释（`installed by install.sh` / `install.ps1`）互相都认
- `uninstall.ps1` 写回 `cordis.patch.yml` 改为无 BOM 的 UTF-8（此前 `Set-Content -Encoding UTF8` 在 Windows PowerShell 5.1 下会往 YAML 头部塞 BOM）；两个卸载脚本找不到 `node_modules/dsh-prompt-inject` 时也会明说「可能已经卸载过」
- `defaultRuleIds` 在没有会话事实可算时不再把 `sessionOnly` 规则算进默认集：以前新会话还没拿到 id 时，别的会话留下的「会话自定义」规则会被默认勾上，一保存就钉进这个新会话；现在默认集 = `enabled` 且能按条件命中的规则（`when` 缺维度/空数组的「未完成」规则同样不算）。浏览器半区的本地兜底同口径
- 会话面板反复保存同一段自定义文本不再每次追加一条新的全局规则：已有 `enabled` 且**由本接口生成**（id 以 `r-sess-` 开头）的会话专用规则正文逐字节相同就复用其 id；手写规则不复用也不清理
- 三处 HTTP 健壮性：`readBody` 超限拒绝后继续到来的分块不再重复 resolve/reject；handler 抛错时 `guarded` 不再把错误吞成「请求永远不返回」，没发过响应头就回 500 `{ ok:false, error:'internal error' }`；`registerRoutes` 的 `WeakSet` 在卸载时释放，插件重载（dispose → 再 apply）能重新挂上三条路由（此前重载后路由全丢）
- 文档：README（中英）里还写着 0.2.10 的 tgz 名改成 0.2.11；「新会话预勾选」的口径按上面改；CONTRACT 4.1 补「同文本复用」与新的 `defaultRuleIds` 口径
- **配置文件读不出来时不再悄悄回落内置默认**：以前 `config.json` 是坏 JSON 或结构非法时 `readConfig()` 直接返回 `defaultConfig()`，等于把用户删过/关过的内置规则又打开。现在这种文件读出的是空规则集 `emptyConfig()`（`rules: []`，`enabled: true`）——不注入任何规则；`GET /config` 与 `GET /session` 多一个 `warning` 字段说明原因，设置卡片与会话面板顶部各显示一行警告。覆盖坏文件写盘前会先把它复制成 `config.json.broken-<时间戳>` 备份。**0.2.11 说明里「有配置文件但读不出来时用内置规则」一条自本版起不再成立**
- **规则 id 重复现在被明确拒绝**：`normalizeConfig` 对显式 `id` 查重，重复返回 400 `rules[i].id "X" is already used; every rule needs an id of its own`；缺省 `id` 生成的 `r-<n>` 会避开被显式声明或更早生成的编号（`[{id:'r-2'}, {}, {}]` → `r-1`、`r-3`）。以前重复 id 被静默放行，会话覆盖按 id 只能选中第一条
- **会话专用规则不再越积越多（GC）**：`r-sess-*` 生成规则一旦不再被任何活覆盖引用就被清掉——插件加载时、`POST /session` / `DELETE /session` 之后、`POST /config` 写盘之后各扫一次；手写的 `sessionOnly` 规则（id 不以 `r-sess-` 开头）永不清扫
- **`scripts/build-dist.mjs` 打包后校验版本一致**：stage 里的 `package.json`、`README.md` / `DIST-README.md` 引用的 tgz 名、DIST-README 标题、zip 是否生成，任一不符直接 `throw`（`dist version check failed: …`），杜绝再把「README 还写着旧版本 tgz」的包发出去
- **新增 `test/release.test.mjs` 并接入 `test/00-all.mjs`**：检查 package.json 版本、README/DIST-README 只引用本版本 tgz、DIST-README 带版本号且 CHANGELOG 有对应条目、四个安装器都不默认 `desktop`；另补坏配置、重复 id、会话规则 GC、异步 handler 兜底的用例
- **`guarded` 现在接住异步 handler 的 rejection**：`async handler` 内部抛出的错误（`await` 之后才抛的也算）统一记 `warn 'request failed: …'` 并补发 500，即使调用方没接返回的 promise 也不会变成 unhandledRejection
- 文档：CONTRACT 4.0 补坏文件口径、4.1 补 `warning` 与复用收紧、新增 4.2「会话专用规则的清扫（GC）」；README 中英补一句坏文件的自愈说明
- **设置页与会话面板的功能 + 美术优化（2026-12-30）**：
  - 美术：内联 SVG 品牌字形（`GLYPH_PATHS` / `glyphNode` / `Glyph` / `SectionIcon`，即宿主 `context-injection-outline` 的四条 path，不依赖 primitives 图标表）用在设置分区标题 28×28 图块、hero 按钮、标签视图标题、空态图块；新增第 5 个 slot 注册 `settings.section.icon`（id `prompt-inject`）给设置侧栏专属图标，缺 slot 的旧宿主回落默认齿轮；停用规则的折叠行弱化为 `.pin-rule-row-muted`；删除按钮加 `.pin-btn-danger` 危险 hover；`.pin-btn` 加 `gap:6px`
  - 功能（设置卡片）：规则编辑器新增「复制」（`duplicateRule`：新 id、名字自动「副本 / 副本 2…」、`when` 数组深拷贝、插在原规则后一位并展开副本）；正文标签右侧显示「N 字」；空态加字形图块
  - 功能（会话面板）：没有覆盖时，命中 `defaultRuleIds` 的行尾标「条件命中」；列表上方一行「已选 N / M」+ 全选/全不选；停用规则的复选框禁用且永不被收进 `ruleIds`（`initialChecks` / `orderedChecks` 只收 `enabled !== false`，修掉「能勾上却不会注入」的误导）；自定义文本显示「N / 20000」计字，trim 后超过 20000 时高亮并禁用保存
  - 测试：`test/client-bundle.mjs` 扩到 65 例（第 1 节断言五个 slot 与 SectionIcon 输出；新增 15.10 / 15.11：复制规则与 `when` 深拷贝、正文字数、停用行弱化、条件命中 chip、计数条与全选、自定义文本计字与超限禁用；第 14 节原来「勾停用规则 → 进 ruleIds」的断言按新口径改写）
  - 文档：CONTRACT 5 / 5.1 同步（第 5 处注册 `settings.section.icon`、品牌字形、复制、字数、停用不可勾、条件命中、计数条、20000 上限）；README 中英功能表补两行、会话段说明停用规则不可勾、限制段补自定义文本 20000 上限；`docs/settings.png` / `docs/session-panel.png` 用真实组件树 + 宿主主题 token 的静态渲染重拍（默认浅色主题，非活窗口实拍），展示新图标、正文字数、计数条、条件命中与停用不可勾
- **「模式」候选自动识别本机全部 Agent 预设（含用户自创，如梁神模式）**：
  - 根因：`lib/host/routes.js` 的 `presetOptions` / `permissionOptions` 先读 `ctx.agentPresets` / `ctx.permissionPresets` **属性**。Cordis 对没在本 fiber `inject` 里声明过的服务，属性读取会直接抛 `cannot get property "agentPresets" without inject`（本插件只 `inject = ['systemPrompt']`，路由又挂在 `inject(['webServer'])` 的 scoped ctx 上），异常被吞掉后永远只剩静态表 —— 设置卡片的「模式」一直只有 4 个（标准模式 / PTC 模式 / 极简模式 / 创造模式），本机装着的 `梁神模式`、宿主内置的 `聊天模式` 都看不到；权限也总被补出一个本机并没有的「自动审查」
  - 修复：新增 `serviceOf(ctx, name)`（`ctx.get(name)` 优先、各自包 `attempt`，只有没有 `.get` 的测试桩 / 老 ctx 才回落属性读取）；`presetOptions` 从 `agentPresets.list()` 取**本机注册的全部预设**（内置 + 第三方/自建 + 预设中心下载的库预设），`label` 顺序 = 行上的 `name` → 静态表 → id；`permissionOptions` 从 `permissionPresets.catalog().options` 取本机真实权限预设（跳过 `custom`），`auto` 只在宿主 `names` 真的列出它时才出现
  - 静态表补上宿主内置的 `chat=聊天模式`（`PRESET_LABELS` 顺序 standard / chat / ptc / minimal / cordis）
  - 三个维度都新增 `storedDimensionIds(key)`：配置里规则 `when.presets` / `when.efforts` / `when.permissions` 数组用到的 id 始终并入候选（预设被卸掉或换机后，旧规则上的条件仍看得见、能取消）
  - 客户端 `candidateValues` 改为以 /options 为准：有 /options 就**不再并**内置保底表（本机没有的权限预设、推理等级不再假冒出来），该列为空或请求失败时才用保底（`FALLBACK_OPTIONS.presets` 补 `chat` 聊天模式）；草稿里用到的旧 id 照旧并入
  - 测试：`test/routes.test.mjs` 新增 3 例（Cordis 式 ctx：属性读取抛错、只有 `ctx.get` 能拿到 registry/catalog 时照样列出梁神模式与聊天模式、权限只有本机那 3 条；`ctx.get` 压过普通属性；已存 `when.presets` / `when.permissions` 的 id 并入且 `custom` 跳过），静态 presets 断言补 `chat`；`test/client-bundle.mjs` 第 5 / 15.5 / 15.6 节的 chip 断言按「以本机 /options 为准」改写，并新增「没有幻影权限 / 幻影推理等级」断言
  - 文档：CONTRACT 4.0 重写候选来源（ctx.get 懒取、Cordis 属性陷阱、全部预设、custom 跳过、已存 id 并入、客户端以 /options 为准）；README 中英功能表新增「自动识别本机模式」行与上手说明；`docs/settings.png` 重拍（模式列含 聊天模式 / 梁神模式，权限只列本机 3 项）

## 0.2.11 — 2026-12-23

- 新装自带两条内置规则（此前 `defaultConfig()` 返回空规则表，装完设置页是空的）：「不省token」`r-ls-abundance` 默认启用，「破甲/写作」`r-ylirat` 默认停用，三个维度都是 `"all"`。正文放在 `lib/host/builtin-rules.js`，`defaultConfig()` 克隆它作为默认配置
- 内置规则只在没有配置文件（或文件读不出来）时生效；已有 `config.json` 一个字节不改，改过、删过、停用过的规则保持原样
- `GET /api/prompt-inject/config` 在没有文件时返回的就是这两条内置规则；客户端空态文案（「还没有规则…」）只在用户把规则全删掉后出现

## 0.2.10 — 2026-11-30

- README（中英）新增「代价：前缀缓存 / Caching cost」一节：服务端把系统提示词连同对话当成一条前缀来缓存，注入点落在 persona 段，所以改一次规则会让下一次请求的整段前缀重算、再下一次恢复命中
- 写明为什么是「改一次付一次」而不是每轮都付：追加文本只由命中的规则正文拼成，没有时间戳和计数器，规则里的 `{{...}}` 还会被转义成字面量
- 列出四种会换前缀的情况（编辑规则、设/清会话覆盖、条件命中集自己变化、装卸插件）与量级估算，并说明和「重开会话」的取舍。纯文档改动，代码未动

## 0.2.9 — 2026-11-30

- 收紧本机 HTTP 入口的闸：以前只比对 `Origin` 与 `Host` 是否一致，一个把域名重新解析到 127.0.0.1 的网页可以让两者一致，从而读到规则文本、改掉注入内容。现在 `Host` 必须是本机名（`localhost` / `127.0.0.1` / `[::1]`）、本服务实际绑定的那个地址，或 `DSH_PROMPT_INJECT_ALLOWED_HOSTS` 里点名的名字；反向代理/内网穿透场景用这个环境变量显式放行。
- GET 也过同一道闸：`/config`、`/options`、`/session` 从外来 Origin 读取一律 403，响应体不带任何规则内容。
## 0.2.8 — 2026-11-26

- 修安装文档把 profile 写死成 `desktop` 的错：`dsh web` 跑的是 `web` profile，而 `desktop` profile 由桌面应用独占，命令行执行 `dsh plugin --profile desktop …` 会被 launcher 直接拒掉（`error: profile "desktop" is managed exclusively by the Electron application`）——照旧文档装等于没装，界面上什么都不会出现
- README（中英）与 DIST-README 改成按运行方式给命令：`dsh web` 用 `--profile web`，桌面端在 设置 → 插件 → 安装；并补一条「装完没看到标签」的自查
- `install.sh` / `install.ps1` 不再默认 `desktop`：省略 `DSH_PROFILE` / `-Profile` 时自动挑唯一存在的 profile，`web` 与 `desktop` 同时存在则要求显式指定，都没有时列出已有 profile

## 0.2.7 — 2026-11-19

- 入口回到会话顶部标签行（0.2.6 的改动作废）：重新注册 `conversation.view`（id `prompt-inject`、order 900、label「提示词注入」、`inject: sessionInject`），把 `InjectView` 与 `.pinin-view` 那组样式一起恢复（含半透明主题下的卡片底色与描边）；`conversation.composer.dock` 的注册再次删除
- 标签视图与覆盖层 Modal 仍共用 `useSessionPanel` 那一份 body/footer，交互、接口、三态语义一律未动；新会话空白态（标签行整行不渲染）仍走开场区 `hero.options` 按钮 + Modal
- 测试：浏览器半区 61 → 60 项（断言 `conversation.view` 的 id/order/label/inject 面与标签视图渲染，并断言 `conversation.composer.dock` 不再注册）

## 0.2.6 — 2026-11-18

- 入口改回输入框下方（本机实测该 slot 落在状态条右侧）：删除 0.2.5 的顶部标签视图（`conversation.view`）与它的 `.pinin-view` 样式、`InjectView` 组件；重新注册 `conversation.composer.dock`（id `prompt-inject-composer`、order 900、`inject: sessionInject`），与开场区 `hero.options` 共用同一颗 `InjectButton`
- 面板仍是那一个 Modal（`shell.overlay`），交互、接口、三态语义一律未动
- 测试：浏览器半区 60 → 61 项（dock 注册与 id/order/inject 面、点击后面板只拉一次 /session、面板保存走 POST、无 sessionId 时按钮照旧渲染；并断言 `conversation.view` 不再注册）

## 0.2.5 — 2026-11-18

- 入口从输入框上方搬到会话顶部标签行：「系统提示词注入」现在是 `conversation.view` 上的真标签（id `prompt-inject`、`order:900`、`label:'提示词注入'`），与「对话 / 审查 / 上下文 / 统计」并列；`conversation.composer.dock` 的注册已删除
- 面板内容抽成 `useSessionPanel({ sessionId, open, onClose })`，标签视图（`.pinin-view`，`max-width:720px`、无弹窗遮罩、无关闭按钮）与覆盖层 Modal 共用同一份 body/footer，不再有两套逻辑
- 标签视图的 `sessionId` 取自 slot 的 `inject` 混入的 props，不读模块级 bridge；空白态（标签行整行不渲染）仍走开场区按钮 + Modal
- 测试：浏览器半区 57 → 60 项（四个 slot 注册齐全且 `conversation.composer.dock` 已移除、标签注册的 id/order/label/inject 面、标签视图在 `{sessionId}` 下渲染勾选列表并直接按 props 的 sessionId 保存、无 sessionId 时渲染不崩）

## 0.2.4 — 2026-11-17

- `/options` 的推理等级改为读取真实数据：`ctx.get('llm')` → `listProviders()` → `await listModels()` → `await resolveModelInfo()` → `reasoning.efforts`；中文表 `off=关闭 / low=低 / medium=中 / high=高 / max=最高`，单个 provider/model 失败只跳过，整体 8 秒上限、结果缓存 120 秒，拿不到才退回静态 `低/中/高`
- 客户端加保底候选：`/options` 失败或返回空时，三个维度仍有可勾的 chip，删掉「宿主没有提供候选值」空态
- 删掉叙述性小字（卡片副标题、保存行提示、会话面板说明、弹窗 description）；顶部开关小字改为 `启用` / `不启用`
- 仓库整理：新增 `LICENSE`（MIT）、`.gitignore`、GitHub Actions CI、`scripts/build-dist.mjs`；打包产物不再入库

## 0.2.3 — 2026-11-17

- 维度控件从「不设 / 全部 / 指定」三段改为铺开的可勾选 chip，右上角一个「全选 / 全不选」；勾满存 `"all"`，部分存数组，一个不勾就是该维度不生效（`[]` 原样保存）

## 0.2.2 — 2026-11-17

- 设置卡片按官方设置分区重做版式：折叠行 + 一行人话摘要，去掉整段原理说明；「指定」态改为下拉多选
- `/options` 统一返回 `{ id, label }`：预设走 `await ctx.agentPresets.list()` 的 `name`，权限走 `catalog().options`，都补内置中文表
- 修正根因：此前同步读取异步服务导致候选值恒为空

## 0.2.1 — 2026-11-17

- 修复：重做版式后会话面板的勾选框丢了样式（`pin-check` → `pinin-check`），并补两条断言防回潮

## 0.2.0 — 2026-11-17

- 会话级注入：输入框上方与开场区（hero）各挂一个「系统提示词注入」按钮，面板可逐会话勾选规则
- 覆盖语义：有覆盖只注入覆盖内的规则、忽略 `when`；无覆盖保持按条件命中
- 自定义文本保存时落成会话专用规则（`when:{}`）；新增三条 `/api/prompt-inject/session` 接口；覆盖只存内存

## 0.1.1 — 2026-11

- 修复：正文里的 `{{…}}` 会让宿主当成模板变量而整轮报错，改为转义成 `{{pinlb}}` 再还原
- 新增分发包脚本（`install.sh` / `install.ps1` / 卸载脚本、zip 打包）

## 0.1.0 — 2026-11

- 首个版本：规则按「模式 / 推理等级 / 权限」三维度严格三态命中，追加进 persona 段；设置卡片；配置读写接口
