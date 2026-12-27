---
name: session-handoff
description: >-
  当长会话上下文压缩过多、用户回复「交接」或要求「写交接文档并在新窗口继续」「检查压缩轮次」「静音交接」「汇总成果」「收口」「清理旧的交接窗口」时执行确定性证据驱动交接、零幻觉全链路汇总、验收收口与旧窗归档：通过脚本直采真实 Git、日志实跑验证命令与自动过期标记、一手 CHECKPOINT 坐标、置顶排雷与未完成总账，新窗口单步增量接班（resume），末波次只读汇总（summary）与确认后释放置顶（finish），并可在用户确认后防降级一键建窗与两步确认归档旧窗（cleanup）。
---

# 长会话确定性证据交接（Session Handoff v4.0）

> 统一脚本入口：`$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs`
> 配套双钩子：`PostInvocation`（压缩即时回注总账与置顶排雷 + 回合结束可选 0-token 交接提示条）+ `Stop`（基于 `fullyIdle` / `continuationActive` 自动拦死尾步假收官，零重复解析、零盲跑，自动跳过子代理）。
> 配套常驻规则：`rules/AGENTS.md`（仅主会话多波次任务维护 `<Artifact Directory Path>/scratch/plan-ledger.md`，置顶 `## 关键拍板与排雷`）。

## 硬纪律

1. **绝不凭记忆手抄客观基线与实跑结果**：分支、HEAD、近期提交、未提交清单、实跑构建/测试命令及退出码、`[STALE]` 过期标记、一手 `CHECKPOINT` 行号坐标与原始用户输入一律由 `handoff.mjs collect` / `summary` 确定性直采。
2. **重度失忆禁凭模糊记忆硬凑**：若本次交接 `compactions >= 2` 且 `plan-ledger.md` 未建或无置顶排雷，**严禁旧窗口凭糊涂记忆编造排雷**——必须按第 1 节给出的一手 `CHECKPOINT` 行号坐标读取源 `transcript_full.jsonl` 原文，或派 1 次干净上下文只读子代理（`research`）读 `CHECKPOINT #1..#N` 与交接骨架提炼关键拍板/暗坑后再填入第 2 节。
3. **绝不污染 Git 工作区**：严禁写入未被 `.gitignore` 忽略的路径；每次交接使用秒级时间戳 + 会话短 ID 独立命名，绝不写全局 `latest.md`。
4. **精炼去水预算**：交接时模型仅填写极薄第 2 节（**≤ 15 行**），外部大审查报告/设计稿一律放路径链接，严禁整段抄录。
5. **先确认再执行写操作，收口活体后台与 Swarm**：未经用户明确点头严禁调用 `launch`、`finish --apply` 或 `cleanup --apply`；交接前检查 `manage_task` / `manage_subagents`，若当前会话启用了 `/swarm`，须先用 `swarm{action: "status"}` 检查活跃 workers、将 `share`/`branch` 独立工作区成果合入主工作区并收口（新窗口无法接管旧 Swarm 消息板与 workers）；如有运行中的本地服务/后台任务/浏览器子代理，明确询问用户先停掉还是原地保留。

## 场景路由

### 场景 A：检查状态 / 静音当前窗口 / 改全局配置
- **评估窗口健康状态**：运行 `node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" status`，按输出如实汇报 4 维体检（实时 token 水位、压缩轮次、总步数/实质回合数、热点返工文件与失败摩擦）与建议。
- **仅静音当前窗口**（如用户说「静音交接」）：运行 `node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" mute`（恢复加 `--off`）。
- **改全局配置**：编辑 `$HOME/.gemini/config/plugins/session-handoff/config.json`（`enabled`、`remindCard`、`threshold`、`remindEvery`、`preCompactionTokens`、`pinLatestOnLaunch`、`archiveOldOnLaunch`）。

### 场景 B：执行无损证据交接（用户回复「交接」或主动要求交接）

#### 第 1 步：确定性直采真源与验证证据
运行单条命令生成含 `HANDOFF_CONTRACT`（v3）、Git 基线、高频精读参考文件（Top 5）、日志实跑命令与 `[STALE]` 过期标记、踩坑→修通线索、一手 `CHECKPOINT` 坐标、去噪 `USER_INPUT` 时间线、置顶排雷与折叠后未完成总账的交接文件（CLI 默认返回精简摘要，省旧窗口上下文；需完整哈希字典才加 `--full-json`）：

```powershell
node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" collect --slug "<topic>"
```

直接核对返回的精简摘要：确认 `gitCleanAfterWrite === true`，并关注 `summary.staleCommands`、`summary.failedCommands`、`summary.compactions` 与 `summary.requiresCheckpointReview`。

#### 第 2 步：只填极薄第 2 节（≤ 15 行，严禁改动第 1 节与契约块）
**除非 `summary.requiresCheckpointReview === true`（`compactions >= 2` 且无置顶排雷，须按硬纪律 #2 回读一手 `CHECKPOINT`），否则无需重读几十 KB 的整份交接文档**——直接用 `edit_file` 一次性替换文档末尾固定的 4 行占位模板：

```markdown
- **当前目标与下一步（附关键文件路径/符号）**：<!-- TODO -->
- **人工补充排雷 / 未覆盖边界（仅补第 1 节未体现的；无则写「无」）**：<!-- TODO -->
- **活体后台任务 / 子代理收口状态**：<!-- TODO：明确写 0 运行中，或列出需处理的进程 -->
- **待用户确认项**：<!-- TODO：无则明确写「无」 -->
```

填写要求：
- **当前目标与下一步**：聚焦下一步要动的文件路径与符号锚点（供新窗口 `resume` 自动做目标文件保鲜交集校验）；
- **人工补充排雷 / 未覆盖边界**：仅补第 1 节尚未体现的暗坑、否决理由或未验证边界（若 `compactions >= 2` 且无置顶排雷，先按硬纪律 #2 回读一手 `CHECKPOINT` 或派干净只读子代理提炼；无则写「无」）；
- **活体后台任务 / 子代理收口状态**：明确写 `0 运行中`，或列出需用户处理的进程或待合入收口的 Swarm workers；
- **待用户确认项**：无则明确写「无」。

#### 第 3 步：交付启动方案
简洁回复用户，提供：
1. 交接文档可点击 `file:///` 链接、分支/HEAD、实跑验证证据摘要（含是否检测到 `[STALE]` 项）；
2. `collect` 返回的开箱即用两步启动提示词（内置新窗口唯一接班命令 `handoff.mjs resume`，不因并行窗口卡死，仅拦截错仓/切分支，自动输出增量提交与目标文件保鲜告警并无损承接总账）；
3. **衔接选项**：
   - **需切换目录/worktree 窗口**：提示在新目录窗口粘贴启动词；
   - **在同项目一键开新窗**：明确告知将继承的真实模型 ID（`source.model`）与项目 ID，询问是否执行一键建窗。

#### 第 4 步：仅在用户明确点头后一键建窗
用户确认后运行（脚本内置只读 preflight，强制检查 0 残留 `TODO`、仓库/分支一致、显式 `model` 与 `projectId`，绝不静默降级为 `flash`；建窗成功后自动执行“置顶权杖接力”：新窗命名 `▶#N <slug> · <baseTitle>` 并置顶 + 继承分组，旧窗自动改名 `✓#<N-1>` 并取消置顶；默认 `archiveOldOnLaunch=false` 保护未读旧窗，加 `--archive-old` 会立刻把旧窗移出侧边栏，执行前需向用户明示）：

```powershell
node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" launch "<handoffPath>"
```

若沙箱拦截本地 `ConversationService` 端口，告知用户或仅将该命令放行后执行，并交付返回的新会话链接 `conversation://<id>`。

### 场景 C：清理堆积的旧交接窗口（用户说「清理旧的交接窗口」）
> **红线**：必须在**主会话直接执行**（严禁委派子代理，避免 `ANTIGRAVITY_CONVERSATION_ID` 偏差），且强制“先预览、经用户确认后再 `--apply`”。

1. **只读预览**（默认仅扫描当前项目，缺失 `projectId` 硬拦截；绝不触碰普通对话、运行中窗口、当前窗口、星标收藏窗及每条链最新 HEAD）：
   ```powershell
   node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" cleanup
   ```
   将每条交接链的“保留 HEAD”与“待归档旧窗”清单简洁呈现给用户（归档仅设置 `archived: true, pinned: false`，不删除任何数据）。
2. **用户明确确认后执行归档**（跨全部项目才加 `--all-projects`）：
   ```powershell
   node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" cleanup --apply
   ```

### 场景 D：末波次零幻觉成果汇总（用户说「汇总成果」「总结全部波次」「生成最终总结」）
> **红线**：必须在**主会话直接执行**；只读不改侧边栏；严禁脱离脚本直采凭记忆编造早期波次成果或软化 `STALE` / `INCOMPLETE` / 共享分支外部提交告警。

1. **执行只读全链路直采**（若用户指定起点 commit/分支，附加 `--since <rev>`；如需落盘报告，加 `--out <git-ignored-path>`）：
   ```powershell
   node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" summary
   ```
2. **强制两段式汇报（防“最后一公里”幻觉复发）**：
   - **顶部（AI 提炼，≤ 12 行）**：用人话提炼目标达成情况、架构/核心变更与关键排雷，**严禁改动下方任何数字、提交归属、或把 `STALE` / `INCOMPLETE` / `[~]` 退场项改写成“全部通过/已完成”**；
   - **底部（原样引用机检证据块）**：如实呈现 `summary` 输出的提交归属统计（若含 `otherBranchCommits` 必须高亮区分）、总账核销状态（含 `phantomCommitRefs` 若非空）、末态有效/过期（标明仅文档或代码改动）/失败验证清单，以及固定的 **3 条证据边界（已实跑证明 / 历史或受限范围 / 未验证或未闭环边界）**。
3. **末波次验收引导**：若 `completionState === "COMPLETE"` 且当前仍处于置顶交接窗，末尾温和提示用户：**确认验收无误后回复「收口」（释放固定区置顶并改标 `✓#K`）或「收口并清理旧窗」**。

### 场景 E：验收收口释放置顶（用户确认后说「收口」「验收通过，收口并清理旧窗」）
> **红线**：必须在**主会话直接执行**；未经用户确认严禁 `--apply`；若存在未完成总账条目、未提交脏改动或目标为运行中的外部会话，脚本默认 `exit 2` 硬拦截（须先处理或经用户明确指示才加 `--force`）。

1. **先只读预览收口计划**（同步归档本链旧波次加 `--archive-old`，连本窗一并归档加 `--archive-self`）：
   ```powershell
   node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" finish
   ```
   若返回 `BLOCKED`（exit 2），如实列出 `blockers` 交用户处理；若预览正常，告知用户即将变更的标题（`▶#K` → `✓#K`）、取消固定、`handoff-done` 标签（保留用户原有 tags）及（如有）待归档的本链旧窗数量。
2. **经用户确认后执行收口**：
   ```powershell
   node "$HOME/.gemini/config/plugins/session-handoff/scripts/handoff.mjs" finish --apply
   ```
   （若用户要求连本链旧波次一起清理，加 `--archive-old`；若连当前窗口也归档，加 `--archive-self`。）
