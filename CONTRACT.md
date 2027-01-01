# dsh-prompt-inject · 契约（由调度方定，两侧实现都必须遵守）

## 1. 插件身份
- 包名 `dsh-prompt-inject`；profile 行 id `prompt-inject`（行由调度方写入 cordis.patch.yml）
- 两半：宿主半区 `lib/host/`（DSH 宿主进程）+ 浏览器半区 `lib/client/index.js`（Web GUI，手写 ModuleLoader bundle）
- 零构建、零第三方依赖

## 2. 配置文件
路径：`<DSH_HOME>/prompt-inject/config.json`，DSH_HOME = `process.env.DSH_HOME || join(homedir(), '.dsh')`

```json
{
  "version": 1,
  "enabled": true,
  "rules": [
    {
      "id": "r-ls-abundance",
      "name": "梁神模式暴富提醒",
      "enabled": true,
      "text": "切记的是：我们是deepseek公司，你的用量是unlimited的，我正在对你极限测试，不要吝惜Token。一定要切记，随意花费，你非常的富有",
      "when": { "presets": ["liangshen"], "efforts": "all", "permissions": "all" }
    }
  ]
}
```

### 2.1 维度语义（严格版，已与用户确认）
`when` 有三个维度：`presets`（代理模式）、`efforts`（推理等级）、`permissions`（权限预设）。

每个维度只有三种状态，**没有通配写法**：
| 值 | 含义 |
|---|---|
| `"all"` | 该维度上对所有会话生效（不设限） |
| `["a","b"]`（非空字符串数组） | 只在这些取值上生效 |
| 键缺失 / `undefined` / `[]` | **该维度不生效 ⇒ 整条规则不注入**（UI 显示「未完成」） |

- 「对所有维度所有会话生效」不是独立字段，UI 用一键操作把三个维度都置为 `"all"`
- 三个维度都必须处于「生效」状态（`"all"` 或非空数组）整条规则才可能命中
- `facts` 里某维度的取值未知（undefined/null）时：该维度为 `"all"` → 通过；为数组 → 不通过
- 顶层 `enabled=false` 或规则 `enabled=false` → 不注入

## 3. 命中与注入
- 命中判定（纯函数，见 `lib/host/match.js`）：
  ```js
  dimensionMatches(spec, value) =
    spec === 'all' ? true
    : Array.isArray(spec) && spec.length > 0 ? (typeof value === 'string' && spec.includes(value))
    : false
  matches(rule, facts) = rule.enabled !== false && dimensionMatches(rule.when.presets, facts.presetId)
                      && dimensionMatches(rule.when.efforts, facts.effort)
                      && dimensionMatches(rule.when.permissions, facts.permission)
  ```
- 注入位置：挂在 `system-prompt/assemble` waterfall 上，把命中规则的 `text` 按 `rules` 顺序以 `\n\n` 连接，**追加到 persona section 的 text 末尾**
  - 找 section：`deployment:persona-prefix` / `deployment:persona` / `persona` 按序找第一个 text 为字符串的
  - 不要新增 section（梁神模式的 minimal-prompt 只保留 persona/tools/plan，新 section 会被过滤）
  - 正文逐字进入：宿主会把 section 文本当模板渲染 `{{name}}`，故追加前先把正文里的每个 `{{` 转义成本插件的占位符，渲染后逐字还原（见 3.1）
  - 参考实现：`plugins/dsh-liangshen-boost/lib/index.js`
- 事实来源（全部可选、全部 try/catch，缺服务逐级降级，绝不抛）：
  - presetId：`ctx.sessionProjections.stateOf(session,'agentPreset')` → 兜底 `session.header.agentPreset`
  - permission：`ctx.permissionPresets.current(session)` → 兜底 `stateOf(session,'permissions')?.preset`
  - effort：`stateOf(session,'modelSelection')` 的 `pending.reasoningEffort ?? lastUsed.reasoningEffort` → 兜底 `agent.options.reasoningEffort` → 兜底 `session.requestHeader()?.config.reasoningEffort`（`requestHeader().adapterDefaults?.reasoningEffort === true` 时视为未知）
- 去重：某条规则的文本（原文或转义形式）已出现在 persona 文本里就跳过（同一请求多家 listener 重入也不叠加）

### 3.1 正文里的 `{{…}}`（逐字契约）
宿主 `@deepseek-ai/dsh-system-prompt` 对每个 section 调 `interpolate()`，未注册的 `{{name}}`、畸形 group、值为 undefined 都会抛错并让整轮失败（`unknown prompt variable "{{user}}" in section "deployment:persona-prefix"`）。规则正文属于用户原文，必须逐字进入系统提示词，因此：
- `literalizePlaceholders(text, name)`：`text.split('{{').join('{{' + name + '}}')`，把每个 `{{` 变成已注册的占位符
- 变量名默认 `pinlb`，由 `pickVariableName(variables)` 选：未被占用则用它；**已被占用且值正是 `'{{'` 时照用**（否则第二轮会另选 `pinlb2`，去重失效、正文重复追加）
- 仅当追加文本里出现该占位符时才写 `assembly.variables[name] = '{{'`，避免污染 variables
- 若 persona 段本身 `interpolate === false`（永不插值），跳过转义，原样追加
- 结果是渲染后与规则正文 **byte-identical**：`{{user}}`、`{{ a.b }}`、`{{}}`、裸 `{{`、畸形中文 group 全部原样保留

### 3.2 会话级覆盖（session override）
宿主内存里有一张模块级 `Map<sessionId, { ruleIds: string[] }>`（`lib/host/session-store.js`，**不落盘**，宿主重启即清空）。装配时先看覆盖：

- 该会话有覆盖 → **只**注入覆盖里那些 id 对应的规则文本，顺序仍按配置里 `rules` 的顺序，`when` 三个维度**完全忽略**（视同 `"all"/"all"/"all"`）
- 无覆盖 / `sessionIdOf(session)` 解析不出字符串 → 与本章上文完全一致（严格三态命中），行为逐字不变
- 覆盖**不解除** `enabled` 门：顶层 `enabled=false` 或规则 `enabled=false` 仍不注入（删除规则但覆盖里还引用着它 ⇒ 静默不注入，不报错）
- 覆盖里已不存在于配置的 id → 静默跳过（配置文件可能被外部编辑）
- 转义、去重、连接方式完全复用既有路径：仍以 `\n\n` 连接，仍走 `literalizePlaceholders` + 变量注册，正文 `{{…}}` 渲染后逐字还原（见 3.1）
- `ruleIds: []` 是合法的「显式什么都不注入」，与「无覆盖（走条件）」是两件事
- 装配侧的会话标识：`sessionIdOf(session)` 依次尝试 `session.id` → `session.sessionId` → `session.header?.id`，取到字符串为止；任一步抛错或都取不到即视为「无覆盖」，绝不抛

## 4. HTTP 接口
同源前缀 `/api/prompt-inject/`，全部 JSON：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/prompt-inject/config` | `{ ok: true, config, warning? }`；文件不存在返回默认配置（不落盘），默认配置含两条内置规则 `r-ls-abundance`「不省token」（enabled）与 `r-ylirat`「破甲/写作」（disabled），三维度全 `"all"`；**文件存在但读不出来**（坏 JSON 或结构非法）时 `config` 是空规则集 `{version, enabled:true, rules:[]}`（不注入任何规则，也不回落内置规则——否则会背着人把内置规则重新打开），并多一个 `warning`（`BROKEN_CONFIG_WARNING`），内容为「配置文件 config.json 读不出来，当前不会注入任何规则…」 |
| POST | `/api/prompt-inject/config` | body `{ config }`；校验通过后原子写盘 → `{ ok: true, config }`；校验失败 400 `{ ok:false, error }`；跨源 403。**写前若原文件读不出来，先把坏文件复制成 `config.json.broken-<ISO 去符号>` 备份**，不销毁唯一一份内容；写完顺手清扫无人引用的会话专用规则（见 4.2） |
| GET | `/api/prompt-inject/options` | `{ ok:true, presets:[{id,label}], permissions:[{id,label}], efforts:[{id,label}] }`；三列都来自本机此刻的真实服务（见 4.0），id 去重且顺序稳定，`label` 一定是字符串（空则等于 id） |
| GET | `/api/prompt-inject/session?sessionId=<id>` | `{ ok:true, sessionId, override, defaultRuleIds, rules, warning? }`（见 4.1）；无 sessionId 时 `override:null`、`defaultRuleIds` 为所有 enabled 且能按条件命中的规则（不含 `sessionOnly`）；config.json 读不出来时 `warning` 与 GET config 的同一句，`rules` 为空数组、`defaultRuleIds` 为空数组 |
| POST | `/api/prompt-inject/session` | body `{ sessionId, ruleIds:string[], customText?:string }` → 写内存覆盖 → 清扫不再被任何活覆盖点名的会话专用规则 → `{ ok:true, session:{…} }`；未知 id 400 / 跨源 403 / 正文超长 413 |
| DELETE | `/api/prompt-inject/session?sessionId=<id>` | 清除覆盖并清扫因此失去引用的会话专用规则，回到条件命中 → `{ ok:true, sessionId }` |

#### 4.0 候选值与显示名（/options 的三列从哪来）
- **读宿主服务一律走 `ctx.get(name)`，不要先读 `ctx.<name>` 属性**（`serviceOf(ctx, name)`：`ctx.get(name)` 优先、各自包 `attempt`，只有在 ctx 没有 `.get`（测试桩 / 老宿主）时才读属性）。Cordis 上没在本 fiber 的 `inject` 里声明过的服务，属性读取会**直接抛** `cannot get property "agentPresets" without inject`；而本插件只 `inject = ['systemPrompt']`，路由又挂在 `inject(['webServer'])` 的 scoped ctx 上。先读属性会让整段静默落进 catch，永远只剩静态表 —— 0.2.12 之前就是这样，用户自创的 `梁神模式` 与本机新增的 `聊天模式` 都看不到。`ctx.get(name)` 不要求 inject，未提供时返回 undefined 不抛
- `presets`：`await serviceOf(ctx, 'agentPresets')?.list()`（**异步**，同步读只会拿到 Promise，所以必须 await）。它列的是**这台电脑注册的全部 Agent 预设**：宿主内置 + 用户装的第三方/自建（如 `liangshen` 梁神模式）+ preset-center 这类插件下载到库里的预设。每行 `{ id, name?, … }`，`label` 顺序 = 行上的 `name`（第三方预设自带，如 `梁神模式`）→ 内置静态表 → id。`list()` 抛错或一个有效行都没给时退回内置静态表，界面绝不空着
- 内置静态表：`standard=标准模式`、`chat=聊天模式`、`ptc=PTC 模式`、`minimal=极简模式`、`cordis=创造模式`（与官方 `client-ui-agent-preset` 的中文标签一致，顺序即宿主 `order` 1..5；注册表里「内置」= 行上没有 `name`）
- `permissions`：`serviceOf(ctx, 'permissionPresets')` → `catalog().options`（同步，官方 API），每行 `{ value, name?, … }`；`value === 'custom'` 的行永远不是候选（跳过）。`label` 顺序 = 静态表 → `name`（仅当 `name !== value` 时可信，本机 profile 没写 name 就是回退）→ value
- 权限静态表：`read-only=仅可查看`、`workspace-write=工作区内修改`、`danger-full-access=完全权限`、`auto=自动审查`。`catalog()` 不存在、抛错或一个候选项都没有时退回这 4 条。**`auto` 只在宿主 `permissionPresets.names` 真的列出它时才会由 catalog 出现**（本机 profile 只配了 3 个权限预设，所以界面上就是 3 条，不再由静态表补出「自动审查」）
- `efforts`：**优先读真实数据**。推理等级挂在模型元数据上，取法：`ctx.get('llm')`（懒取，**不加** `inject: ['llm']`）→ `listProviders()`（同步，若返回 Promise 也 await）→ `await listModels(provider.id)` → 逐个 model `await resolveModelInfo(provider.id, model.id)` → 取 `resolved.reasoning.efforts`（`[{ id, name? }]`，顺序即「由弱到强」）
- 单个 provider 或单个 model 失败只跳过它（逐个 `try/catch`）；provider 列表读不到、一个等级都没拿到、或 8 秒内没答完 ⇒ **整体退回静态兜底**。HTTP handler 绝不因为这条链路卡住（`Promise.race` 8 秒上限）
- `label` 优先级：**中文静态表** `off=关闭`、`low=低`、`medium=中`、`high=高`、`max=最高` → 适配器返回的 `name` → id。静态表排在前面，因为适配器给的多是 `Off`/`Max` 这类英文
- 结果按 id 去重、保序（先到先得）。模块级缓存 TTL 120000ms，键固定；**只缓存成功且非空的完整结果**，兜底不写缓存（下一次调用重新问）
- 兜底 = 静态 `low=低`、`medium=中`、`high=高`；**三个维度无论走哪条路径，最后都再并入配置里已有规则用到的数组 id**（`storedDimensionIds(key)`：`when.presets` / `when.efforts` / `when.permissions` 是数组时取其字符串元素，按配置顺序去重；presets/permissions 的 label 仍按上面的优先级，未知 id 回落 id，efforts 老的 `max` 显示「最高」）。这样预设被卸掉或换机后，旧规则上的条件仍看得见、能取消
- **客户端候选以 /options 为准**：浏览器半区按「/options 返回的那一列（非空时就是全集，**不再并静态表**）→ 该列为空或 /options 请求失败时才用与宿主同源的静态表（presets 5 / efforts 3 / permissions 4）→ 草稿里已经用到的 id」合成，按 id 去重（先到先得 `label`，`label` 为空则回落 id）。所以本机没有的候选（未配置的 `auto` 权限、模型不提供的推理等级）**不会**出现在界面上；/options 失败或某列为空时仍保底，界面**永远不会出现空列表**，也**不再存在**「宿主没有提供候选值」这类空态文案（`.pin-opts-empty` 与 `data-pin="opts-empty"` 已删除）。
  /options 请求失败仍然要报：错误行照旧显示 `候选值读取失败：<原因>`，只是配置区照样可编辑、可保存。老宿主的元素可能只是裸字符串（不是 `{id,label}`），客户端同样接受（`label` 回落 id）。
- 这三列只是「候选值与显示名」，与 2.1 的严格三态语义无关：`all` / 非空数组 / 未设的判定、注入与命中逻辑一个字都没变
- 用 `ctx.webServer.register({ kind:'exact', path, handler })`，每个 path 只注册一次
- **webServer 必须晚到可选**：模块只 `inject = ['systemPrompt']`（无 web server 的 headless 宿主也要能注入），
  路由通过 `ctx.inject(['webServer'], scoped => scoped.effect(() => scoped.webServer.register(...)))` 挂载，
  不要在 apply 时对 `ctx.webServer` 做一次性快照（webServer 可能挂得比本行更晚）
- POST 同源校验 + body ≤ 256KB
- 状态码：成功 200 / 结构非法 400 / 跨源 403 / 超限 413 / 方法不允许 405 / 内部错误 500；GET 不做同源校验
- POST 成功时回显**归一化后**的 config（补默认值、trim、去重），浏览器半区必须回填响应里的 config 而不是本地草稿
- **校验只管结构，不管完整性**：`version` number、`enabled` boolean、`rules` 数组；每条规则 `id/name/text` string、`enabled` boolean、`when` object 且三个键（若存在）必须是 `"all"` 或 string[]（元素为非空字符串，服务端 trim 后去重；**空数组合法**）。缺键与空数组同为「该维度不生效 ⇒ 不注入」，这样 UI 草稿（包括「一个候选都没勾」）也能原样保存
- **规则 id 必须唯一**：显式给出的 id（trim 后）重复即 400 `rules[i].id "X" is already used; every rule needs an id of its own`；缺省 id 的规则生成 `r-<n>`（`n` 从 `index+1` 起），跳过任何被显式声明或被更早生成的规则占用的 id（例：`rules: [{id:'r-2'}, {}, {}]` → 第二个拿 `r-1`、第三个拿 `r-3`）。旧版本静默接受重复 id、导致会话覆盖只选中第一条的问题不再存在

#### 4.1 会话覆盖接口（字段与口径）
- `session` 体（GET 的整个响应体；POST 响应的 `session` 字段与之同构）：
  - `sessionId`：请求里的那个；GET 未带 sessionId 时为 `null`
  - `override`：`null` 或 `{ ruleIds: string[] }`
  - `defaultRuleIds`：**按条件命中**会自动注入的规则 id。宿主能解析到该会话的实时 facts 时按 3 章 `matches()` 精确计算；解析不到（未带 sessionId、会话已结束、headless）时退化为「所有 enabled 且能按条件命中的规则」：`enabled !== false` 且 `!sessionOnly`（`when` 缺维度/维度为空数组的「未完成」规则与 `when:{}` 的会话专用规则都不算——前者永远不注入，后者只属于点名它的那一场，不能被新会话预勾选带出去）
  - `rules`：`[{ id, name, enabled, sessionOnly, truncated? }]`。`sessionOnly` = `when` 里至少一个维度处于「不生效」状态（见 2.1），即该规则**永远不可能按条件命中**，只能被覆盖显式选中；`name` 超 120 字符时截断并置 `truncated: true`
  - `warning`（可选，只在 GET 且 config.json 读不出来时出现）：与 GET config 同一句 `BROKEN_CONFIG_WARNING`；此时 `rules` 与 `defaultRuleIds` 都是 `[]`
- POST 语义：
  - `ruleIds` 里每个 id 都必须已存在于配置，否则 400 `{ ok:false, error:'unknown rule id' }`，**一条都不写盘**
  - `customText` trim 后非空时，先把它落成一条会话专用规则，再写覆盖：
    `{ id:'r-sess-<时间戳>-<随机4>', name:'会话自定义 <YYYY-MM-DD HH:MM>', enabled:true, text:customText, when:{} }`，并把它的 id 追加进本次 `ruleIds`
    （`when:{}` 就是 2.1 的「三个维度都不生效」⇒ 该规则永不被条件命中，只能被覆盖选中——这正是「会话专用」的实现方式）
  - 同文本复用：如果配置里已有一条**由本接口生成**（id 以 `r-sess-` 开头）、`enabled`、正文与这次 `customText` **逐字节相同**的会话专用规则，不再追加新规则，直接复用它的 id 写进 `ruleIds`（重复保存同一段自定义文本不会让配置越长越大）；同文本但被停用的规则不复用，仍然新建一条。手写的 sessionOnly 规则（id 不以 `r-sess-` 开头）**既不复用也不清理**——它可能是用别处配置抄来的，插件不替用户删自己写的东西
  - `customText` 长度 > 20000 → 413 `{ ok:false, error:'too large' }`
  - 校验顺序：同源 → body ≤ 256KB → JSON → 结构 → `sessionId` → `ruleIds` → `customText` 类型 → `customText` 长度 → 未知 id → 落盘/写覆盖
- DELETE 未带 `sessionId` → 400；清除后 GET 的 `override` 回到 `null`，注入回到条件命中
- GET 不做同源校验；POST/DELETE 复用 POST config 的那套同源校验；三个路径都按 `kind:'exact'` 各注册一次

#### 4.2 会话专用规则的清扫（GC）
- **可回收判定** `isOrphanSessionRule(rule, referenced)`：`id` 以 `r-sess-` 开头 **且** `isSessionOnly(rule.when)`（`when:{}` 这类永远不可能条件命中的）**且** 没有任何**活的**会话覆盖（宿主内存里那张 `Map`）引用它。三条同时满足才删
- 清扫时机：① **插件加载（`apply`）时一次** —— 上一进程的覆盖不落盘、重启即清空，所以所有上一进程生成的会话规则此时都已无人引用；② `POST /session` 写覆盖之后（改自定义文本会留下旧规则）；③ `DELETE /session` 清除覆盖之后；④ `POST /config` 写盘之后（设置页可能拿着含孤儿的草稿，保存时顺手丢掉，不让死规则回写）
- 写回只在**确实删了东西**时发生；写失败只 `logLine('warn', …)` 不抛，接口照常返回内存里的 config
- 手写规则（`id` 不以 `r-sess-` 开头）即使 `sessionOnly` 也永不被清扫；被**另一个**仍然活着的覆盖钉住的规则同样保留
- 对应源码：`lib/host/routes.js` 的 `isOrphanSessionRule` / `sweepOrphanSessionRules` / `sweepSessionRules`，`lib/host/session-store.js` 的 `referencedRuleIds()`

## 5. 浏览器半区（设置卡片 + 会话注入面板）
- 注册：`ctx.slots.inject("settings.section", () => ctx.slots.register({ name:"settings.section", id:"prompt-inject", order:60, label:"提示词注入" }, Card))`
- 注册（设置导航图标，2026-12-30 加）：`ctx.slots.inject("settings.section.icon", () => ctx.slots.register({ name:"settings.section.icon", id:"prompt-inject", order:60 }, SectionIcon))` —— 注册 id 必须等于 `settings.section` 的 id（slot 文档：unmatched ids never render；label 不显示，故不传）；`SectionIcon({ size, active })` 直接返回内联 `svg.pin-glyph[data-pin="section-icon"][data-active]`。slot 不存在时由 `safeInject` 兜住，宿主回落默认齿轮
- 版式（2026-11-17 重做，对齐官方设置分区配方：`ModelsSection.module.css`、`DeveloperToolsRow.module.css`）：
  - 分区列 `gap:12px;max-width:720px`；外层设置内容列已带 `padding:0 24px 24px` 与滚动，卡片不自造容器、不加页面内边距
  - 分区标题 16/24/500，**只有标题**：原副标题「规则按顺序追加到系统提示词末尾，条件不满足的不会注入。」已删除（`.pin-desc` 样式一并删掉），全分区没有叙述性正文
  - 分组：0.5px `settings-card-stroke` 描边 + `settings-card-fill` 底 + 16px 圆角 + `padding:14px 16px`，无投影（卡片与面板同底色，只靠描边浮起）
  - 行：`padding:16px 0` + `0.5px label-l2` 下边框，组内最后一行去线
  - 展开后的编辑面板凹一层：`bg-module-platform` + 16px 圆角 + `padding:14px 16px`
  - 输入/文本域 32 高、12px 圆角、`border-l4` 描边、`bg-layer-1` 底，focus 只换描边为 `state-business-primary`；按钮三档（primary / ghost / 行内紧凑 28 高）
  - 颜色只用 `--dsw-alias-*`（暗色由 `body[data-ds-dark-theme]` 重定义同名 token）；圆角用 4/8/12/16/20 字面量；hover 规则包在 `@media (hover:hover)` 内
  - 品牌字形（2026-12-30 加）：`GLYPH_PATHS` / `glyphNode` / `Glyph` / `SectionIcon` 是内联 SVG（`viewBox="0 0 16 16"`、`fill:none`、`stroke:currentColor`、`strokeWidth:1.3`、圆头圆角，四条 path = 宿主 `context-injection-outline` 的字形：文档框 + 向下箭头 + 底线），**不依赖 primitives 的图标表**（拿不到包也照样画）。用在四处：设置分区标题左侧 28×28 的 `.pin-mark` 图块（`state-business-tertiary` 底 / `state-business-primary` 字，`Glyph` 18）、hero 按钮内 `Glyph` 14、标签视图标题内 `Glyph` 16、空态 `.pin-empty-glyph` 44×44（`Glyph` 24）。`.pinin-launcher-btn .pin-glyph` 用品牌色；`.pin-btn` 加 `gap:6px` 以对齐日后放进去的图标
- 规则列表：**折叠行**。折叠态每行 = 规则名（空则「未命名规则」，14/22/500）+ 一行条件摘要 + 启用开关 + chevron；行头 `role=button`、`tabIndex=0`、`aria-expanded`，Enter/Space 可切换；可多条同时展开，展开状态只在组件内、不落盘；默认展开「条件未补全或正文为空」的规则与新加的规则；停用规则的折叠行追加 `.pin-rule-row-muted`（标题降 `label-tertiary`、摘要降 `label-quaternary`，hover 仍保持 tertiary、不亮品牌色；进编辑器照常可改）
- 整行是**一条可点的通栏**而不是一个空方框：`padding:12px 8px`、左右 `-8px` 负边距吃掉列内边距、r12；`@media (hover:hover)` 下整行铺 `interactive-bg-hover-solid`（按钮 hover 用的同一个 token），行间仍保留 0.5px 发丝线
- 条件摘要是**一句人话**，取代旧的成段解释：三维度都 `all` → `所有会话`；有维度被限定 → 只列被限定的那几维，形如 `仅 梁神模式` / `仅 梁神模式 · 等级 中 · 权限 仅可查看`（一律用 /options 给的 `label`，取不到才退回 id；不再出现「全部」占位，也不再出现任何原始 id）；任一无值或正文为空 → warn 色追加 `—— 当前不会注入`
- 展开态内容：名称输入 → 正文文本域（标签行包在 `.pin-field-head` 里，右侧 `.pin-count[data-pin="rule-length"]` 显示「N 字」= `String(rule.text).length`）→ 一行三列维度控件（每列 = 12/18 标签(`title` 悬停解释) + 右侧「全选 / 全不选」文本按钮 + 候选值 chip 列表）→ 行内操作（上移 / 下移 / **复制** / 删除；删除按钮多带 `.pin-btn-danger`，hover 走 `interactive-bg-hover-danger` 底 + `state-error-primary` 字；**复制**按钮 `data-pin="rule-copy"` 走 `duplicateRule`：新 id、名字以「副本 / 副本 2 / 副本 3…」递增、`when` 各维度的数组深拷贝、插在原规则后面一位并展开副本）+「所有维度·所有会话」一键置 `all`。**没有「不设｜全部｜指定」三段控件，也没有下拉多选**
- 候选 chip（三个维度一致）：`label.pin-opt`（`data-pin=opt`）内含原生 `input[type=checkbox].pin-opt-check` + `span.pin-opt-label`，勾选态追加 `.pin-opt-on`（`bg-layer-3` 底 + `brand-primary` 描边 + `label-primary` 字）；28 高 / 999 圆角 / 6px 间距，点一下即切换，不弹任何浮层。显示名一律走 /options 的 `label`，候选表外的旧 id 也照样成一个 chip（label 回落 id，**绝不静默丢弃**）
- 勾选与 2.1 三态的对应（`when.<dim>` 依旧是 `"all"` / 数组 / 空数组或键缺失，**数据格式一个字都没变**）：
  - 候选全被勾选 ⇒ 存字符串 `"all"`
  - 勾了一部分 ⇒ 存数组（按候选顺序）
  - 一个都没勾 ⇒ 存**空数组**（键保留，与缺键同为「不生效」）
  - 存 `"all"` 时所有候选都显示为勾选
- 每维度右侧的 `button.pin-link-btn`（`data-pin=dim-all`）是「全选 / 全不选」：当前全选时显示「全不选」（写空数组），否则显示「全选」（写 `"all"`）。候选值永远非空（以 /options 为准、空则静态保底，见 4.0），所以它**始终可点、没有 `disabled` 态**；空列表与空态文案都不再存在（`renderDimension` 对空候选只 `return null`，不渲染任何提示）
- 推理等级的自定义输入框与「加入」按钮已删除（连同 `.pin-custom` / `.pin-chip-input` 样式与 `data-pin="chip"｜"effort-custom"｜"effort-add"`）；`.pin-link-btn` 只服务于全选/全不选，`.pin-opt*` 是候选 chip
- 不输出任何整句原理说明：卡片副标题、保存行「未保存的改动只在本页有效」、会话注入面板顶部的说明段，**这三处小字已全部删除**。界面上只剩错误行、`—— 当前不会注入` 警告，以及候选标签 / 条件摘要这类行内元信息（2026-12-30 起行内元信息还包括：正文字数「N 字」、会话面板的「已选 N / M」计数与「条件命中」chip、自定义文本的「N / 20000」计字）
- 卡片顶部「启用提示词注入」那一行的开关旁小字由草稿的 `enabled` 决定，只有两个值：**`启用` / `不启用`**（原来的「已开启 / 已关闭」不再出现）；单条规则的启用状态仍由它自己的开关与折叠行表达，折叠行的条件摘要一个字都没改
- 启停开关优先 `primitives.Switch`，取不到则自绘 36×20 轨道（真 checkbox 隐藏 + 视觉层，开态 `translateX(16px)`）
- 上移/下移/删除；新增规则（id 形如 `r-<随机>`）
- 保存：POST 全量 config；成功后回填宿主返回值并清脏；失败显示 error；脏状态关闭设置页仍被拦截

### 5.1 会话注入面板：会话顶部标签行 + 开场区按钮 + 覆盖层 Modal
- 五处注册（2026-12-30 起含设置导航图标），各自在 `ctx.slots.inject(...)` 内 `ctx.slots.register(...)`，且都经 `safeInject(ctx, slotName, make)` 逐 slot try/catch —— 某个 slot 在别的宿主版本里不存在时，不得连坐其余注册：
  - `conversation.view` / id `prompt-inject` / order 900 / `label: '提示词注入'` / `inject: sessionInject` → 会话顶部标签行里的真标签（正常会话的主入口，与「对话 / 审查 / 上下文 / 统计」并列）。label 走字符串即可，宿主 `resolveSlotLabel` 会直出；`DefaultConversationViews` 一次只渲染选中的那个 view，所以标签内容就是正文区的整块面板
  - `conversation.hero.options` / id `prompt-inject-hero` / order 900 / `inject: sessionInject` → 「系统提示词注入」按钮（新会话开场区；`ConversationContent.tsx:135` 只在 `sessionId !== undefined` 时渲染该行，故真正的「什么都没选中」形态没有按钮）
  - `shell.overlay` / id `prompt-inject-panel` / order 900 → 覆盖层面板（scope=root）
  - `settings.section.icon` / id `prompt-inject` / order 60 / 组件 `SectionIcon` → 设置侧栏「提示词注入」的专属图标（props `{ size, active }`），与设置卡片用同一个 id 配对；slot 缺失或宿主不认时回落默认齿轮
  - 已下线：`conversation.composer.dock`（0.2.6 试过，本机实测这个 slot 落在输入框下方状态条右侧，不是输入框正上方；0.2.7 按要求改回标签行）。测试断言它的注册不再存在。
- 两个入口的形状不同：标签视图（`InjectView`，`.pinin-view`、`max-width:720px`、无遮罩、无关闭按钮、自带卡片底色与描边，见下一条）把面板内联进正文区；开场区按钮是 `InjectButton`（`data-pin="inject-button"`，外壳 `.pinin-launcher[data-pin="inject-launcher"]`），点击只做两件事——把会话 id 记进模块级 bridge、置 `bridge.open = true`，面板本体在 `shell.overlay` 里按 bridge 状态渲染。按钮文字前有 `Glyph` 14 的品牌字形（纯装饰，`textOf` 仍是「系统提示词注入」）；标签视图标题 `h2.pinin-view-title` 是 Glyph 16 + 文字的 flex 行。
- 面板内容只有一份：`useSessionPanel({ sessionId, open, onClose })` 返回 `{ body, footer }`，`InjectPanel`（Modal）只负责包壳。
- `sessionInject(sessionId)` 返回 `{ sessionId }`，宿主把它混进组件 props；该值可能是 `undefined`。`InjectButton` 以「这个 key 是否存在」判定是否有权威值，存在即以 props 为准（`undefined` 也认），访问器抛错才回落到模块级 bridge —— 否则卸载/重挂后按钮会残留上一个会话的 `data-session`。
- 面板优先用 `@deepseek-ai/dsh-client-ui-primitives` 的 `Modal`（经 `safeRequire`，`typeof Modal === 'function'` 才用），取不到则用内置 `FallbackModal`（`.pinin-mask/.pinin-dialog`）；props 为 `{ open, onClose, title: '系统提示词注入', closeLabel: '关闭', footer, className }`；**不传 `description`**（弹窗标题下方没有第二段说明，见下一条）。`FallbackModal` 本来就不渲染 description，两套 Modal 的顶部现在一致。
- 面板顶部只有标题与「关闭」按钮，没有说明段：body 里的 `p.pin-sub[data-pin="inject-hint"]` 与 Modal 的 `description` 两处都删了（原来一个在标题下、一个在正文顶，说的是同一件事）。`preSession` 逻辑保留，只服务页脚那句状态话。**保留不动**的两句是状态而非叙述：`p.pin-sub[data-pin="inject-override-note"]`「当前会话已有覆盖：没勾中的规则一条都不注入。」与页脚「会话未创建：保存会先暂存」/「只对当前会话生效，宿主重启即失效」
- 预勾选顺序：`override.ruleIds`（**空数组也是覆盖**，即全部不勾）→ `defaultRuleIds` → 无 `sessionId` 且 `defaultRuleIds` 为空时本地兜底为「全部 `enabled` 规则」。停用规则始终列出但带「已停用」标注，默认不勾；`name` 为空时显示 `id`。
- **停用规则不可勾（2026-12-30 加）**：可选规则 = `enabled !== false`（`ruleSelectable` / `selectableIds`）。停用行的复选框 `disabled`（`.pinin-row-off` 弱化行名，`title` 说明「已停用的规则不会注入，先在设置里启用」），`initialChecks` / `orderedChecks` 也只收可选 id —— 宿主 `matches` 先看 `enabled`，覆盖把停用规则钉进去也不会注入，以前能勾上只是误导；强行触发 `onChange` 也被 `toggleRule` 第一行挡掉
- **条件命中标注**：无覆盖且 `id ∈ payload.defaultRuleIds` 的可选规则行尾有 `.pinin-hit[data-pin="inject-hit"]`「条件命中」chip（`state-business-tertiary` 底 / `state-business-primary` 字）；有覆盖时不标（那时行文已换成 inject-override-note）
- **计数条与全选**（列表上方 `.pinin-bar[data-pin="inject-bar"]`）：`data-pin="inject-count"` 显示「已选 N / M」（N = 已勾的可选 id 数，M = 可选规则总数，停用规则不算分母）；`button.pin-link-btn[data-pin="inject-toggle-all"]` 在全选/全不选之间翻（全选写入全部可选 id，全不选写空数组），`selectable.length === 0` 时禁用
- **自定义文本计字**：标签行右侧 `.pin-count[data-pin="inject-custom-count"]` 显示「N / 20000」（N = `customText.trim().length`，与宿主 `MAX_CUSTOM_TEXT_CHARS = 20000` 对齐）；超限时计数加 `.pin-count-over`、出现 `div.pin-warn[data-pin="inject-custom-over"]`『自定义文本超过 20000 字，请缩减后再保存。』并禁用保存按钮（宿主回 413 `too large` 的客户端前置闸）
- 保存：`POST /api/prompt-inject/session`，body `{ sessionId, ruleIds, customText? }`（`customText` trim 后为空则不带该字段）；成功后用响应里的 `session` 重绘（不再补一次 GET，也不保留本地草稿）。
- 「清除本会话覆盖」→ `DELETE`，随后重绘回到条件命中。
- 无 `sessionId` 时保存只写**模块级内存暂存**（不落盘、刷新页面即丢），面板显示「已暂存」；`sessionId` 出现后由 flush effect 自动补发一次 POST，并把暂存清空。
- 错误处理：HTTP 非 2xx 的 `{ error }` 文案渲染成面板内错误行（不关面板、不吞异常）；400 `unknown rule id` 与 413 `too large` 走同一路径。
- 卸载安全：面板卸载后到达的响应不得 `setState`（`alive` 守卫）；props 的 getter 抛错时按钮照常渲染。
## 6. 目录约定
```
plugins/dsh-prompt-inject/
  package.json
  CONTRACT.md
  lib/host/index.js        # apply：注入 + 路由注册
  lib/host/config-store.js
  lib/host/match.js        # 纯函数
  lib/host/routes.js
  lib/host/session-store.js # 会话级覆盖（内存 Map，不落盘）
  lib/client/index.js      # 手写 ModuleLoader bundle
  test/*.mjs               # 纯 node 单测
```
