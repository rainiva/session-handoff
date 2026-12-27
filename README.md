# Session Handoff — Antigravity 长会话防失忆与无损交接插件

> **长对话聊久了，AI 突然失忆、漏掉未做完的波次、提前假装干完收工，或者想换新窗口却怕上下文丢失、模型被降级？**
>
> **Session Handoff** 是专为 Antigravity 打造的本地插件：它在后台默默盯住上下文水位与压缩事件，压缩时自动把未完成清单与踩坑排雷塞回上下文；当对话该换新窗口时，只需回复两个字 **「交接」**，自动采集真实 Git 与实跑测试证据，并支持确认后不降级模型一键开新窗。

---

## 核心能力（你能直接感受到的 4 件事）

1. **压缩不失忆**：长任务发生上下文压缩时，自动把「置顶关键拍板/排雷」和「尚未勾销的任务清单」立即回注给 AI，已完成波次自动折叠省上下文。
2. **尾步防“假收官”**：如果压缩恰好发生在回答末尾导致 AI 漏掉后续步骤停了下来，会自动温和拉回续跑一次（等子代理、用户主动取消或已续跑过绝不打扰）。
3. **无痛换新窗口**：在首次压缩前（默认 ~380K tokens）和压缩达阈值（默认 3 轮）时，在回答末尾给出不消耗模型 token 的提示条；回复 **「交接」** 即可自动生成带真实 Git 基线、实跑测试结果与 `[STALE]` 过期标记的交接文档。
4. **防降级一键建窗 + 置顶权杖接力**：经你确认后可一键在同项目打开新窗口，强制继承当前真实模型（绝不静默降级为 `flash`）与侧边栏分组；新窗自动命名 `▶#N <slug> · <主题>` 并置顶，旧窗自动改名 `✓#<N-1>` 并取消置顶（默认不自动归档，保护你还没来得及读的旧波次汇报）；等扫完未读，一句「清理旧的交接窗口」即可两步确认安全批量归档旧窗。

---

## 1 分钟安装

### 环境要求
- 已安装 **Antigravity**、**Git** 与 **Node.js ≥ 20**（如需运行自带 LCOV 覆盖率门禁，建议 Node.js ≥ 22）。

### 安装命令

**Windows (PowerShell)**：
```powershell
git clone https://github.com/rainiva/session-handoff.git "$HOME\.gemini\config\plugins\session-handoff"
```

**macOS / Linux**：
```bash
git clone https://github.com/rainiva/session-handoff.git "$HOME/.gemini/config/plugins/session-handoff"
```

安装完成后，在 Antigravity 的 **Plugins Manager** 中确认 `session-handoff` 已启用，新开一个对话窗口即可生效。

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
插件会在后台自动监测上下文水位与压缩轮次。当接近首次压缩或达到提醒阈值时，回答末尾会自动显示一条仅你可见（0 token）的提示卡片：

> **首次压缩前无损交接预告**：当前窗口上下文水位已达 **~405K / ~512K tokens**（已跑 180 步），即将触发首次压缩（本预告每会话仅提示 1 次）。
> 若当前阶段刚好收尾，趁尚未发生有损压缩直接回复 **「交接」** 最干净；回复 **「静音交接」** 关闭本窗口提醒。

### 2. 想换新窗口：3 步无损接班
1. **回复「交接」**：在旧窗口直接发送 `交接`（或 `/session-handoff`）。
2. **自动采集真实证据**：插件自动从 Git 与本地日志直采分支、HEAD、未提交文件哈希、实跑测试命令及 `[STALE]` 过期标记、踩坑→修通步骤、源日志一手 `CHECKPOINT` 行号坐标与未完成总账；AI 仅补写 ≤ 15 行收尾摘要。
3. **无缝切到新窗口**（二选一）：
   - **同项目一键开新窗**：确认 AI 汇报的模型与项目 ID 后点头同意，自动打开新窗口接班；
   - **手动 / 切目录开新窗**：复制生成的两步启动提示词粘贴到新窗口即可。

### 3. 常用对话口令速查

| 你想做什么 | 直接在对话里说 |
| :--- | :--- |
| 整理当前进度并换新窗口 | `交接` / `把当前进度整理成交接文档，准备在新窗口继续` |
| 体检当前窗口健康状态（4 维指标） | `检查当前会话已压缩多少轮并评估是否需要交接` |
| 批量归档堆积的旧交接窗（两步预览确认） | `清理旧的交接窗口` |
| 仅关闭当前窗口的交接提示条 | `静音交接`（不影响多波次总账的压缩防失忆保护） |
| 调整全局提醒阈值 | `把长会话交接提醒的压缩阈值改成 4 轮` |

### 4. 多波次交接后的侧边栏视觉分层
置顶区永远只保留每条长任务**唯一的最新活跃窗口**，下方未读区无损保留你还没看过的旧波次（且带 `✓#` 清晰退场标记）：

```text
置顶区（唯一活跃 HEAD，绝不点错）:
  ▶#4 egl-s3 · Wave 2 C++
  ▶#5 test · Dead Code And

未读区（未读旧汇报零丢失，看完随时说「清理旧的交接窗口」归档）:
  ✓#3 egl-s2 · Wave 2 C++   ●
  ✓#2 egl-s1 · Wave 2 C++   ●
```

---

## 安全与隐私承诺

- **100% 本地运行，零外部上传**：全部脚本仅操作本机日志文件、状态文件与本地 Git 仓库，不向任何第三方服务上传代码或对话（一键建窗仅在你明确点头后调用本机 Antigravity `ConversationService`）。
- **绝不写脏 Git 工作区**：交接文档默认落盘至已 `.gitignore` 的 `local/handoff/` 或会话 `scratch/` 目录；遇到未忽略路径默认拒绝写入。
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

## 进阶与开发者文档

<details>
<summary><strong>点击展开：架构原理、CLI 速查与测试质量门禁（覆盖率 + 28 项变异杀伤力）</strong></summary>

### 架构流程

```mermaid
flowchart LR
  A["PostInvocation 钩子（唯一读盘与解析主控）"] -->|"新压缩 + 有未完成总账"| B["立即回注置顶排雷与未完成总账"]
  B -->|"尾步且非静音/交接"| C["落一次性票据 pendingStopCheckAt"]
  C --> D["Stop 钩子（零日志扫描、撕票放行）"]
  D -->|"NO_TOOL_CALL + fullyIdle + 未续跑"| E["返回 continue 自动拉回假收官"]
  F["handoff.mjs collect"] -->|"直采 Git / 日志证据 / CHECKPOINT 坐标"| G["生成 v3 交接快照"]
  G --> H["handoff.mjs launch（只读 preflight + 防降级建窗）"]
  G --> I["handoff.mjs resume（错仓/切分支拦截 + 增量告警 + 承接总账）"]
```

### 核心设计要点

1. **零盲跑双钩子协作（`PostInvocation` + `Stop`）**：
   - **`PostInvocation`**（[`scripts/compact-watch.cjs`](scripts/compact-watch.cjs)）：检测到新压缩且 `scratch/plan-ledger.md` 有未完成项时（遵循首次建账 `+1000ms` 防回声），立即回注置顶排雷与未完成总账并推进水位；若是尾步且非静音/直接交接，落一次性 `pendingStopCheckAt` 并暂缓提醒卡片；通过 512 B 首行嗅探跳过全部子代理。
   - **`Stop`**：零日志扫描、零总账解析，只读并立即撕毁 `pendingStopCheckAt`；仅在 `NO_TOOL_CALL && fullyIdle === true && continuationActive !== true` 时触发 1 次轻续跑。
2. **置顶排雷活页总账（[`rules/AGENTS.md`](rules/AGENTS.md)）**：
   - 仅主会话多波次任务维护 `<Artifact Directory Path>/scratch/plan-ledger.md`，顶部置顶 `## 关键拍板与排雷`（≤ 6 KB 独立区，不计入 `unmarkedCount`/`hasOpenWork`，全波次勾销后交接仍完整保留）。
3. **证据驱动确定性 CLI（[`scripts/handoff.mjs`](scripts/handoff.mjs)）**：
   - `collect [--cwd <dir>] [--slug <topic>] [--out <path>]`：直采 Git 基线与轻量脏文件哈希、从 `transcript.jsonl` 抽取实跑验证命令（支持双层引号参数、真实 `<SYSTEM_MESSAGE>` 多任务打包解析与自动 `[STALE]` 过期检测）、踩坑→修通线索、`transcript_full.jsonl` 一手 `CHECKPOINT` 行号坐标及去噪用户诉求时间线；
   - `resume <handoff-file> [--cwd <dir>] [--artifact-dir <dir>] [--force] [--no-adopt]`：兼容 v2/v3 交接单，仅对错仓（同仓 linked worktree 通过 `git-common-dir` 放行）与切分支做 `exit 2` 硬拦截；对并行提交与原地改写非阻断输出增量与目标文件保鲜告警，并无损承接总账；
   - `launch <handoff-file> [--model <id>] [--title <str>] [--dry-run] [--skip-preflight] [--allow-todo] [--no-pin] [--archive-old] [--no-baton]`：只读 preflight 校验后透传 `projectId`/`environmentId`、`handoff-root:` 血缘标签、前置 `▶#N` 短标题与真实 `model` 调用 `CreateConversation`，建窗成功后执行顺序安全“置顶/改名/分组权杖接力”；
   - `cleanup [--apply] [--project-id <id>] [--all-projects]`：默认只读预览（缺失 `projectId` 硬拦截），按血缘 tag + `summary` 唯一父边迭代回溯分组，强制保留普通对话、每条链 HEAD、运行中/当前/星标/单窗会话，`--apply` 后一键归档旧交接窗；
   - `status` / `mute [--off]` / `prompt <handoff-file>`：4 维健康体检、按会话静音开关、导出两步启动词。

### 运行测试与质量自证门禁

```powershell
# 日常单测回归（全密封测试，不依赖宿主 config.json 与环境变量）
node --test --test-timeout=30000 .\tests\compact-watch.test.mjs .\tests\handoff-kit.test.mjs

# 确定性测试质量自证门禁：
# 1. 生产代码 LCOV 覆盖率硬门槛（仅计 scripts/*）
# 2. 隔离副本 config.json + 恶意环境变量全量 7 项双毒化密封自检
# 3. 28 项语义变异体隔离并发杀伤力验证（要求 28/28 = 100% KILLED，输出精确击杀用例）
node .\scripts\test-quality.mjs
```

</details>

---

## License

[MIT](LICENSE)
