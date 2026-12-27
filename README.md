# Session Handoff — Antigravity 长会话防失忆与无损交接插件

> **长对话聊久了，AI 突然失忆、漏掉未做完的波次、提前假装收工？换新窗口怕丢上下文、怕模型被静默降级？多波次交接后侧边栏堆满同名窗口，任务干完还一直挂在“固定”区、或者末波汇总靠脑补编造早期进度？**
>
> **Session Handoff (v4.0)** 是专为 Antigravity 打造的本地插件：它在后台自动盯住上下文水位与压缩事件，压缩时立刻把未完成清单与踩坑排雷塞回上下文；需要换窗时，回复 **「交接」** 自动采集真实 Git、跨回合高频精读参考文件 Top 5 与分流去噪后的实跑测试证据（CLI 精简摘要省旧窗上下文），确认后不降级模型一键开新窗并传递置顶权杖；全部波次做完后，一句 **「汇总成果」** 产出全链路零幻觉证据总结（含子代理/Swarm 轻感知提示），确认验收后一句 **「收口」** 释放置顶并可顺手归档旧窗。

---

## 核心能力（你能直接感受到的 6 件事）

1. **压缩不失忆**：长任务发生上下文压缩时，自动把「置顶关键拍板/排雷」和「尚未勾销的任务清单」立即回注给 AI，已完成波次自动折叠省上下文。
2. **尾步防“假收官”**：如果压缩恰好发生在回答末尾导致 AI 漏掉后续步骤停了下来，会自动温和拉回续跑一次（等子代理、用户主动取消或已续跑过绝不打扰）。
3. **轻量证据驱动无痛换窗**：在首次压缩前（默认 ~380K tokens）和压缩达阈值（默认 3 轮）时，在回答末尾显示 0-token 提示条；回复 **「交接」** 即可自动生成带真实 Git 基线、未修改高频精读参考文件 Top 5、验证/普通命令分流结果与 `[STALE]` 过期标记的交接文档——CLI 默认返回精简摘要免去旧窗重读全文，新窗口一步增量接班少摸黑。
4. **防降级一键建窗 + 置顶权杖接力**：经你确认后在同项目一键开新窗，强制继承当前真实模型（绝不静默降级为 `flash`）与侧边栏分组；新窗自动命名 `▶#N <slug> · <主题>` 并置顶，旧窗自动改名 `✓#<N-1>` 并取消置顶，默认保留未读旧汇报不丢信息。
5. **末波次零幻觉成果汇总（`summary`）**：跨全部交接跳批量直采 Git DAG 净变更、共享分支并行/外部提交拆分、跨全链子代理/Swarm 派发轻感知提示、总账全量核销与幽灵提交打假、全链路验证命令末态保鲜分级（严格区分当前末态有效 `FRESH PASS`、后续仅改文档或改代码的 `STALE` 与 `FAIL`，绝不拿普通运维命令冒充验证通过）以及每跳第 2 节脉络，固定输出 3 条证据边界。
6. **验收收口释放置顶（`finish`）+ 安全批量清理（`cleanup`）**：末波次在等待你验收前继续留在“固定”区绝不失踪；你确认验收后一句 **「收口」** 经防假收口门禁校验，将标题改为 `✓#K`、取消置顶并打上 `handoff-done` 标签（可选同步归档本链旧波次）；随时也可一句 **「清理旧的交接窗口」** 两步确认批量归档旧窗——**只归档不删除**。

---

## 1 分钟安装与升级

### 环境要求
- 已安装 **Antigravity**、**Git** 与 **Node.js ≥ 20**（如需运行自带 LCOV 覆盖率门禁，建议 Node.js ≥ 22）。

### 首次安装

**Windows (PowerShell)**：
```powershell
git clone https://github.com/rainiva/session-handoff.git "$HOME\.gemini\config\plugins\session-handoff"
```

**macOS / Linux**：
```bash
git clone https://github.com/rainiva/session-handoff.git "$HOME/.gemini/config/plugins/session-handoff"
```

> **提示（想把源码放在独立项目目录开发）**：Antigravity 只会从 `$HOME/.gemini/config/plugins/<name>` 自动发现插件。若希望实体代码放在独立目录（例如 `D:\path\to\session-handoff`），可关闭 Antigravity 后在 `$HOME\.gemini\config\plugins\session-handoff` 建一条 NTFS Junction（Windows 免管理员权限：`New-Item -ItemType Junction -Path "$HOME\.gemini\config\plugins\session-handoff" -Target "D:\path\to\session-handoff"`）或符号链接指过去，单一真源且插件实时生效。

安装完成后，在 Antigravity 的 **Plugins Manager** 中确认 `session-handoff` 已启用，新开一个对话窗口即可生效。

### 从旧版本升级
```powershell
git -C "$HOME/.gemini/config/plugins/session-handoff" pull
```

### 验证是否可用
在任意对话中直接输入：
> `检查当前会话已压缩多少轮`

或在终端快速测试脚本入口：
```powershell
node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs"
```

---

## 日常怎么用（不需要背命令行）

### 1. 平时正常干活：自动低打扰守护
插件会在后台自动监测上下文水位与压缩轮次。当接近首次压缩或达到提醒阈值时，回答末尾会自动显示一条仅你可见（不消耗模型 token）的提示卡片：

> **首次压缩前无损交接预告**：当前窗口上下文水位已达 **~405K / ~512K tokens**（已跑 180 步），即将触发首次压缩（本预告每会话仅提示 1 次）。
> 若当前阶段刚好收尾，趁尚未发生有损压缩直接回复 **「交接」** 最干净；回复 **「静音交接」** 关闭本窗口提醒。

### 2. 想换新窗口：3 步无损接班
1. **回复「交接」**：在旧窗口直接发送 `交接`（或 `/session-handoff`）。
2. **自动采集真实证据（低上下文开销）**：脚本从 Git 与本地日志流式直采分支、HEAD、未提交文件哈希、跨回合高频精读参考文件 Top 5、分流去噪的实跑测试命令及 `[STALE]` 过期标记、踩坑→修通步骤、源日志一手 `CHECKPOINT` 行号坐标与未完成总账；CLI 默认向旧窗返回极简摘要，AI 无需重读整份交接文档，直接 1 次编辑补写 ≤ 15 行收尾摘要（重度压缩且无置顶排雷时仍强制回读一手 `CHECKPOINT`）。
3. **无缝切到新窗口**（二选一）：
   - **同项目一键开新窗**：确认 AI 汇报的模型与项目 ID 后点头同意，自动打开新窗口接班并把置顶权杖交给新窗口；
   - **手动 / 切目录开新窗**：复制生成的两步启动提示词粘贴到新窗口即可。

### 3. 多波次生命周期：从交接接力到零幻觉汇总与收口

Antigravity 侧边栏会截断标题右侧。插件把核心状态与跳数**前置**，形成完整闭环：

```text
进行中（置顶区仅留每条长任务唯一活跃 HEAD，未读区无损保留旧汇报）:
  置顶区: ▶#9 device-gates · Wave 2 C++ ...
  未读区: ✓#8 egl-stage    · Wave 2 C++ ...   ●
          ✓#7 egl-fix      · Wave 2 C++ ...   ●

末波干完 → 零幻觉汇总（仍留置顶区等你验收，绝不提前藏起）:
  在 #9 回复「汇总成果」→ 自动直采全链 Git、共享分支拆分、总账核销与末态保鲜测试表

验收通过 → 正式收口（释放固定区，还给新任务）:
  在 #9 回复「收口并清理旧窗」→ #9 改名 ✓#9 并取消置顶（打上 handoff-done），#0..#8 安全归档
```

**安全兜底承诺（绝不误伤）**：
- **只归档，永不删除**：`finish` 与 `cleanup` 仅设置 `archived: true, pinned: false`，聊天记录与产物完整保留在 Antigravity 已归档列表中，随时可查回；
- **防假收口硬门禁**：`finish` 默认拦截未勾销总账（含未标状态项）、未提交脏工作区及运行中的外部目标会话；且无损保留你的自定义 `annotations.tags`；
- **默认仅限当前项目 + 6 类窗口强制免疫**：`cleanup` 永不触碰普通非交接对话、每条链最新 HEAD（含已收口 `handoff-done` 终稿）、运行中/取消中窗口、当前窗口、星标收藏窗与单窗交接；并兼容清理 v3.0 历史 `[交接]` 旧窗。

> **适合夜跑/无人值守用户的模式**：默认 `archiveOldOnLaunch: false` 优先保护未读汇报；若习惯通宵连续跑多波次，把 `config.json` 的 `archiveOldOnLaunch` 改为 `true`（或单次建窗加 `--archive-old`），每交接一波就会自动归档上一波。

### 4. 常用对话口令速查

| 你想做什么 | 直接在对话里说 |
| :--- | :--- |
| 整理当前进度并换新窗口 | `交接` / `把当前进度整理成交接文档，准备在新窗口继续` |
| 汇总全部波次的真实成果与证据边界 | `汇总成果` / `汇总全部波次的真实成果并给出证据边界` |
| 确认验收通过，取消置顶并收口 | `收口` / `确认验收通过，执行收口并清理旧的交接窗口` |
| 体检当前窗口健康状态（4 维指标） | `检查当前会话已压缩多少轮并评估是否需要交接` |
| 批量归档堆积的旧交接窗（先预览再确认） | `清理旧的交接窗口` |
| 仅关闭当前窗口的交接提示条 | `静音交接`（不影响多波次总账的压缩防失忆保护） |
| 调整全局提醒阈值 | `把长会话交接提醒的压缩阈值改成 4 轮` |

---

## 安全与隐私承诺

- **100% 本地运行，零外部上传**：全部脚本仅操作本机日志文件、状态文件与本地 Git 仓库，不向任何第三方服务上传代码或对话（一键建窗、收口与旧窗归档仅在你明确确认后调用本机 Antigravity `ConversationService`）。
- **绝不写脏 Git 工作区**：交接与汇总报告默认落盘至已 `.gitignore` 的 `local/handoff/` 或会话 `scratch/` 目录；遇到未忽略路径（含跨盘符 Junction 路径）默认拒绝写入。
- **只归档、绝不删除**：清理与收口流程从不调用删除对话接口，所有历史旧窗均可在已归档列表中找回。
- **完全可控，随时静音或关闭**：提示卡片不占用模型上下文 token，可按单个窗口静音，也可在 `config.json` 单独关闭卡片只保留防失忆功能。

---

## 配置项（`config.json`）

编辑插件根目录下的 [`config.json`](config.json)（或通过同名环境变量覆盖）：

```json
{
  "enabled": true,
  "remindCard": true,
  "threshold": 3,
  "remindEvery": 2,
  "preCompactionTokens": 380000,
  "pinLatestOnLaunch": true,
  "archiveOldOnLaunch": false
}
```

| 字段 | 默认值 | 环境变量 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `true` | `SESSION_HANDOFF_ENABLED` | 插件总开关 |
| `remindCard` | `true` | `SESSION_HANDOFF_REMIND_CARD` | 回答末尾 0-token 交接提示条独立开关（关闭时防失忆保护仍生效） |
| `threshold` | `3` | `SESSION_HANDOFF_THRESHOLD` | 首次弹出交接提醒的压缩轮次阈值 |
| `remindEvery` | `2` | `SESSION_HANDOFF_REMIND_EVERY` | 首次提醒后每新增多少轮再提醒一次（`0` 表示每会话仅提醒 1 次） |
| `preCompactionTokens` | `380000` | `SESSION_HANDOFF_PRE_COMPACTION_TOKENS` | 0 压缩时首次压缩前 1 次预告的水位阈值（`0` 关闭） |
| `pinLatestOnLaunch` | `true` | `SESSION_HANDOFF_PIN_LATEST_ON_LAUNCH` | 一键建新窗成功后自动置顶新窗并取消旧窗置顶 |
| `archiveOldOnLaunch` | `false` | `SESSION_HANDOFF_ARCHIVE_OLD_ON_LAUNCH` | 建新窗后自动归档旧窗（默认 `false` 保护未读；托管夜跑可设为 `true`） |

---

## 常见问题（FAQ）

- **Q：为什么最后一波做完了不会自动取消固定？**  
  因为在你回来验收前，挂在「固定」区能让你一眼找到最终汇报；且只有人能决定是否验收通过（避免还没看就沉进未读列表或追改返工）。看完后回复 **「收口」** 即可立刻释放置顶并改标 `✓#K`。
- **Q：归档后的旧交接窗口还能找回吗？**  
  可以。`finish`、`cleanup --apply` 和 `archiveOldOnLaunch` 只设置 `archived: true`，绝不删除数据，在 Antigravity 侧边栏的已归档列表中随时可以重新打开或取消归档。
- **Q：同一个仓库并行开了好几个窗口一起往 `main` 提交，末波次汇总会不会串账？**  
  不会静默串账。`summary` 会提取本链各跳真实执行提交与总账引用，将区间提交拆分为「本链实录提交」与「同分支外部/未实录提交」，一旦存在并行提交会直接告警并单列本链触达文件。
- **Q：会话里用过子代理或 `/swarm` 模式，交接和汇总会受影响吗？**  
  交接前会提醒先检查并合入/收口活跃 Swarm workers（因新窗口无法接管旧 Swarm 消息板）；末波次 `summary` 会跨全链统计子代理与 Swarm 派发记录，当出现未归属提交或主窗 0 有效测试时主动给出诚实提示，避免将 worker 的独立提交或测试误判为外部污染或未验证（平时无此情况则完全静默零打扰）。
- **Q：超长会话的 `transcript_full.jsonl` 几十上百 MB，交接会不会爆内存或卡死？**  
  不会。v4.0 已改为 64KB→512KB 有界完整行头切片与 256KB 原始 `Buffer` 跨块流式扫描（含单行 8MB 保护与多字节 UTF-8 跨块零乱码处理），同时支持 `antigravity` / `antigravity-ide` / `antigravity-cli` 多端默认目录精准探测与沙箱/日志格式异常显式告警。
- **Q：升级前产生的 `[交接] ...` 旧窗口也能清理吗？**  
  可以。`cleanup` 支持三层血缘识别（`handoff-root:` 标签 → 交接提示词中的 `conversation://` 父链接 → 严格受限的旧标题回溯），升级前堆积的历史交接链也能精准分组并只保留每条链最新的头窗口。
- **Q：一键开新窗口时会不会把模型悄悄降级成 `flash`？**  
  不会。`launch` 内置只读 preflight 门禁，强制显式透传当前源会话的真实 `model` ID；缺失模型或存在未填 `TODO` 时直接硬拦截。

---

## 进阶与开发者文档

<details>
<summary><strong>点击展开：架构原理、CLI 速查与测试质量门禁（8 模块 LCOV 覆盖率 + 28 项核心红线变异门禁）</strong></summary>

### 架构流程

```mermaid
flowchart LR
  A["PostInvocation 钩子（唯一读盘与解析主控）"] -->|"新压缩 + 有未完成总账"| B["立即回注置顶排雷与未完成总账"]
  B -->|"尾步且非静音/交接"| C["落一次性票据 pendingStopCheckAt"]
  C --> D["Stop 钩子（零日志扫描、撕票放行）"]
  D -->|"NO_TOOL_CALL + fullyIdle + 未续跑"| E["返回 continue 自动拉回假收官"]
  F["handoff.mjs collect"] -->|"直采 Git / 日志证据 / CHECKPOINT 坐标"| G["生成 v3 交接快照"]
  G --> H["handoff.mjs launch（preflight + 防降级建窗 + 置顶权杖接力）"]
  G --> I["handoff.mjs resume（错仓/切分支拦截 + 增量告警 + 承接总账）"]
  H -->|"末波次只读汇总"| J["handoff.mjs summary（Git 拆分 + 总账打假 + 跨跳保鲜）"]
  J -->|"验收后释放置顶"| K["handoff.mjs finish（防假收口 + ✓#K 取消固定 + 可选归档本链旧窗）"]
  H -->|"跨链批量整理"| L["handoff.mjs cleanup（只读预览 -> 确认归档旧窗）"]
```

### 核心设计要点

1. **零盲跑双钩子协作（`PostInvocation` + `Stop`）**：
   - **`PostInvocation`**（[`scripts/compact-watch.cjs`](scripts/compact-watch.cjs)）：检测到新压缩且 `scratch/plan-ledger.md` 有未完成项时（遵循首次建账 `+1000ms` 防回声），立即回注置顶排雷与未完成总账并推进水位；若是尾步且非静音/直接交接，落一次性 `pendingStopCheckAt` 并暂缓提醒卡片；通过 512 B 首行嗅探跳过全部子代理。
   - **`Stop`**：零日志扫描、零总账解析，只读并立即撕毁 `pendingStopCheckAt`；仅在 `NO_TOOL_CALL && fullyIdle === true && continuationActive !== true` 时触发 1 次轻续跑。
2. **置顶排雷活页总账（[`rules/AGENTS.md`](rules/AGENTS.md)）**：
   - 仅主会话多波次任务维护 `<Artifact Directory Path>/scratch/plan-ledger.md`，顶部置顶 `## 关键拍板与排雷`（≤ 6 KB 独立区，不计入 `unmarkedCount`/`hasOpenWork`，全波次勾销后交接仍完整保留）。
3. **v4.0 无环模块化确定性 CLI（薄入口 [`scripts/handoff.mjs`](scripts/handoff.mjs) + 5 个单一职责模块 `scripts/lib/{git,contract,transcript,conversation,summary}.mjs` + 纯计算叶模块 [`scripts/summary-core.mjs`](scripts/summary-core.mjs)）**：
   - `collect [--cwd <dir>] [--slug <topic>] [--out <path>] [--full-json]`：直采 Git 基线（含 `rootHeadSha` / `rootTitle` 血缘锚点）与轻量脏文件哈希、跨不同回合去重的高频精读参考文件 Top 5、64KB→512KB 有界头切片与 256KB 原始 Buffer 流式防爆 `transcript_full.jsonl` 一手 `CHECKPOINT` 坐标、回合窗口精确工具配对、验证/普通命令分流与自动 `[STALE]` 过期检测、踩坑→修通线索及去噪用户诉求时间线；CLI 默认返回精简摘要省旧窗上下文（含 800ms 沙箱不可达 `metadataWarning` 与 6 类事件 `schemaWarning`），`--full-json` 输出完整结构；
   - `resume <handoff-file> [--cwd <dir>] [--artifact-dir <dir>] [--force] [--no-adopt]`：兼容 v2/v3 交接单，仅对错仓（同仓 linked worktree 通过 `git-common-dir` 放行）与切分支做 `exit 2` 硬拦截；对并行提交与原地改写非阻断输出增量与目标文件保鲜告警，并无损承接总账；
   - `launch <handoff-file> [--model <id>] [--title <str>] [--dry-run] [--skip-preflight] [--allow-todo] [--no-pin] [--archive-old] [--no-archive-old] [--no-baton]`：只读 preflight 校验后透传 `projectId`/`environmentId`、`handoff-root:<rootId>` 血缘标签、前置 `▶#N` 短标题与真实 `model` 调用 `CreateConversation`，建窗成功后执行顺序安全“置顶/改名/分组权杖接力”；
   - `summary [--since <rev>] [--handoff <path>] [--cwd <dir>] [--out <path>] [--format json|md] [--allow-unignored]`：突破 `MAX_LINEAGE_HOPS=8` 沿磁盘全链回溯（上限 64 跳），批量合并 Git 查询，5 级严格 Git 起点解析（含仓库 root commit 空树回退与 `history_rewritten` 拒造假）、共享分支本链/外部提交拆分、跨全链子代理/Swarm 派发轻感知提示、总账全量核销与 `phantomCommitRefs` 批量打假、跨跳验证/普通命令分流末态保鲜分级（含 `docsOnlyChange` 标注且绝不误升 `freshPass`）、每跳第 2 节脉络与固定 3 条证据边界；
   - `finish [--apply] [--force] [--archive-old] [--archive-self] [--conversation-id <id>] [--project-id <id>]`：默认只读预览；未完成总账/脏工作区/`gitErrors`/外部运行会话硬拦截（`exit 2`）；`--apply` 先释放目标窗口（交接窗改名 `✓#K`、取消置顶、无损合并 `handoff-done` 标签并清理 `pendingStopCheckAt`；普通单窗不强加 `✓#0` 防误入 Edge C），可选仅归档本链旧波次（前置严格 HEAD 校验，不可 `--force` 绕过）；
   - `cleanup [--apply] [--project-id <id>] [--all-projects]`：默认只读预览（缺失 `projectId` 硬拦截），按 3 层血缘规则成链分组（Edge C 排除 `handoff-done`，`scoreHead` 保证 `▶ > handoff-done > legacy > ✓`），强制保留普通对话、每条链 HEAD、运行中/取消中、当前窗、星标与单窗会话，`--apply` 后仅执行可逆归档；
   - `status [--transcript <path>] [--artifact-dir <dir>]` / `mute [--off]` / `prompt <handoff-file>`：4 维健康体检、按会话静音开关、导出两步启动词。

### 运行测试与质量自证门禁

```powershell
# 日常单测回归（全密封测试，不依赖宿主 config.json 与环境变量）
node --test --test-timeout=30000 .\tests\compact-watch.test.mjs .\tests\handoff-kit.test.mjs

# 确定性测试质量自证门禁（建议在物理目录运行，或直接运行本脚本自动解析 realpath）：
# 1. 生产代码 LCOV 覆盖率硬门槛（仅计 scripts/**/*，自动校验 8 个生产文件全覆盖无漏网）
# 2. 隔离副本 config.json + 恶意环境变量全量 7 项双毒化密封自检
# 3. 28 项高危安全与反幻觉红线变异体隔离并发杀伤力验证（要求 28/28 = 100% KILLED，输出精确击杀用例）
node .\scripts\test-quality.mjs
```

</details>

---

## License

[MIT](LICENSE)
