# session-handoff (v3.0)

Antigravity 全局插件：基于实测平台钩子边界打造的**零盲跑双钩子防失忆** + **日志实跑验证证据直采** + **单步增量接班（`resume`）**系统。

## 核心设计

1. **零盲跑双钩子协作（`PostInvocation` + `Stop`）**：
   - **`PostInvocation`**（唯一读盘/解析主控）：检测到新压缩且 `plan-ledger.md` 有未完成项时（无论中途还是尾步，遵循首次建账 `+1000ms` 防回声），**立即**回注置顶排雷与未完成总账并推进水位；若是尾步且非静音/直接交接，在状态文件落一次性标记 `pendingStopCheckAt` 并暂缓交接提示条；
   - **`Stop`**（零日志扫描、零总账解析）：只读并立即撕毁 `pendingStopCheckAt`；仅当 `terminationReason === "NO_TOOL_CALL" && fullyIdle === true && continuationActive !== true` 时返回 1 句轻提醒 `decision: "continue"` 自动拉回假收官（等子代理 `fullyIdle=false`、用户取消或已续跑过一次时绝不误触发）；
   - 回答末尾 0-token 交接提示条由 `config.json` 中独立开关 `remindCard` 控制（默认 `true`），并附带实时 token 水位与总账余项；0 压缩但实时水位达到 `preCompactionTokens`（默认 `380000`）时，每会话自动触发 1 次首次压缩前无损预告；通过 512 B 首行嗅探跳过全部子代理（经 303 份真实日志实测 0 误差）。
2. **置顶排雷活页总账（`rules/AGENTS.md`）**：
   - 单文件 `<Artifact Directory Path>/scratch/plan-ledger.md`：顶部紧跟 `# 标题` 置顶 `## 关键拍板与排雷`（≤ 6 KB 独立区，永远放所有 `## Wave` 之前防截断，不计入 `unmarkedCount`/`hasOpenWork`，即使全波次勾销交接时仍完整携带）。
3. **证据驱动确定性 CLI（`scripts/handoff.mjs`）**：
   - `collect`：直采 Git 基线 + 轻量 `dirtyFileHashes`（≤ 256 KB 脏文件哈希）、从 `transcript.jsonl` 自动配对抽取最近 12 条非纯查询实跑命令与真实退出码（兼容双层 JSON 参数、后台任务终态、自动基于 `startStep`/`startTime` + 脏文件 mtime + HEAD 提交时间贴 `[STALE]` 过期标记）、踩坑→修通步骤线索、源 `transcript_full.jsonl` 一手 `CHECKPOINT` 精确行号坐标、去噪 `USER_INPUT` 时间线及置顶排雷/总账；
   - `resume <file>`（合并替代旧 `verify` + `adopt`，兼容读取 v2/v3 交接单）：仅对**错仓库（同仓 worktree 通过 `git-common-dir` 放行）与切分支**做 exit 2 硬拦截；对并行窗口新增提交/脏改动非阻断输出增量清单（含 `HISTORY_REWRITTEN` 与已脏文件原地改写检出）+ 目标引用文件保鲜告警，并一步无损承接源 `plan-ledger.md`；
   - `launch <file>`：只读 preflight 校验后，透传 `projectId`/`environmentId`、动态多跳标题与真实 `model` 调用 `CreateConversation`（拒绝静默降级 `flash`）；
   - `status` / `mute` / `prompt`：4 维健康体检（实时 token 水位、压缩轮次、步数/回合数、热点返工文件与近期失败摩擦）、按会话静音、导出两步启动词。

## 配置项（`config.json`）

```json
{
  "enabled": true,
  "remindCard": true,
  "threshold": 3,
  "remindEvery": 2,
  "preCompactionTokens": 380000
}
```

- `enabled`：总开关（环境变量 `SESSION_HANDOFF_ENABLED`）。
- `remindCard`：回答末尾 0-token 交接提示条独立开关（默认 `true`，环境变量 `SESSION_HANDOFF_REMIND_CARD`；关闭时防失忆保护仍生效）。
- `threshold`：首次提醒的压缩轮次（默认 `3`，环境变量 `SESSION_HANDOFF_THRESHOLD`）。
- `remindEvery`：首次提醒后每新增多少轮在回合结束时再提醒（默认 `2`，`0` 表示每会话仅一次，环境变量 `SESSION_HANDOFF_REMIND_EVERY`）。
- `preCompactionTokens`：0 压缩时首次压缩前 1 次无损预告的实时 token 水位阈值（默认 `380000`，`0` 关闭，环境变量 `SESSION_HANDOFF_PRE_COMPACTION_TOKENS`）。

## 运行测试

```powershell
# 日常单测回归（全密封隔离，不依赖宿主 config.json）
node --test --test-timeout=30000 .\tests\compact-watch.test.mjs .\tests\handoff-kit.test.mjs

# 确定性测试自证门禁（生产代码 LCOV 覆盖率硬门槛 + 毒化 config.json 密封自检 + 18 项隔离变异杀伤力）
node .\scripts\test-quality.mjs
```
