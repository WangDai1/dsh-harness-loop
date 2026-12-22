# Harness² → DeepSeek Harness 适配设计

> 源项目：`google-research/harness2`（Harness²，让 agent harness 在使用中自我改进的研究原型）。
> 目标：在 DeepSeek Harness（DSH）里交付一个**可安装、可验证**的 Harness² 风格闭环插件 `dsh-harness2`（0.3.0 起由此前的 `dsh-harness-loop` 更名）。
> 本文记录机制映射、取舍、以及哪些部分已验证 / 未验证。

## 1. Harness² 的核心机制（源码提炼）

| 机制 | 含义 | 可移植性 |
| --- | --- | --- |
| 轨迹采集 | 把一次任务的对话、工具调用、结果整理成可分析的轨迹 | DSH 的 Session 事件日志天然就是轨迹，且更完整 |
| 事后反思（Reflector） | 任务结束后用 LLM 读轨迹，产出"下次该怎么做得更好"的候选改进 | 用 `ctx.llm.stream` 在 `turn/end` 后异步执行 |
| 候选改进（Proposal） | 改进不是直接改写，而是带证据的候选：提示词 / 工具 / 技能 / 协作方式 | 落盘为 Lesson，带 status 生命周期 |
| 应用改进 | 把候选写回 harness 的提示词、工具说明、技能库 | 动态 prompt section + 运行时 skill 注册 |
| 经验复用 | 跨任务积累经验，后续任务启动时注入 | 经验库存于 profile 级目录，所有会话共享 |

Harness² 的关键思想不是"让模型自己改代码"，而是**短反馈环**：轨迹 → 反思 → 候选 → 应用 → 下一次任务受益。DSH 的插件体系（事件日志、prompt section、skills registry、tools registry、llm service）刚好把每一环都有对应的官方扩展点，因此适配是"换骨架"，不是"重新发明"。

## 2. DSH 扩展点映射（全部经 `cordis_inspect` 核实）

| 闭环环节 | DSH 扩展点 | 关键契约 |
| --- | --- | --- |
| 轨迹采集 | `ctx.on('session/event', (session, event) => …)` | post-commit、fire-and-forget；事件含 `turn/start`、`turn/end`、`user/message`、`assistant/message`、`tool/call`、`tool/result` |
| 反思触发 | `turn/end` 事件 + 冷却 + 去重 | `TurnEndReason.kind`: completed/aborted/blocked/error/max-tokens/interrupted/forked |
| 反思执行 | `ctx.llm.stream(GenerateOptions)` | `messages` 可用 `RequestUserInput = {role:'user', content}`（无需 id/source）；`system` 为字符串；返回 `AsyncIterable<StreamChunk>` |
| 模型选择 | `session.requestContext()` → `ctx.agentDefaultModel.currentSelection()` | 跟随会话当前模型，避免另配一套凭据 |
| 改进注入（提示词/协作/工具指导） | `ctx.systemPrompt.section({name, order:number, text:(assembleCtx)=>string})` | 文本在每次装配时求值；DSH 负责 in-history 更新 |
| 改进注入（技能） | `ctx.skills.register(SkillRegistration)` | `{name, description, whenToUse, content, source:'runtime', provider}`，返回 disposer |
| 人机控制面 | `ctx.tools.register(ToolDefinition)` | 单个 `dsh-harness2` 工具：status/reflect/list/read/apply/deactivate/reject |
| 经验持久化 | profile 目录下 JSON 文件（本插件自管） | 见 §4 的取舍说明 |

## 3. 生命周期设计

```
turn/end
   │  (冷却 120s、每会话串行、全局队列)
   ▼
采集自上次游标以来的事件 → 压缩成轨迹（上限 24k 字符）
   ▼
   LLM 反思（跟随会话模型，默认不指定 temperature，超时 120s）
   ▼
解析 JSON proposals（容错：代码围栏、花括号配平、字段校验）
   ▼
Propose → Probe → Compose（无工具模型级探针）
   ├─ 从事件中提取最后一个实质用户任务，剔除系统提醒与“继续”类控制消息
   ├─ 同一任务分别运行 baseline 与最多 2 个候选 system prompt，不注册工具
   └─ composer 对照行为输出，可组合/改写候选，给出 adopt/confidence/reason
   ▼
Lesson 落盘（candidate）＋ 证据（sessionId/turn/seq/摘录）
   ├─ prompt / collaboration / tool-guidance：composer adopt 且置信度 ≥ 0.6 自动 active
   │     → 下一次 prompt 装配即生效（动态 section）
    └─ skill：默认保持 candidate，需 `dsh-harness2 apply` 才注册为运行时技能
   ▼
下一会话/下一步：section 注入 active lessons + 本会话待审候选提示
```

去重：同 kind + 归一化标题已存在时，不新建，而是合并证据、提升置信度、更新内容。
安全：反思只读轨迹；技能内容仅注册为文本技能，不生成可执行代码；不修改其他插件的工具 schema（工具类改进以"使用指导"形式注入提示词）。

## 4. 关键取舍（及原因）

1. **零依赖、纯 ESM、Host-only**。`storageDomain` / `sessionProjections` 的 schema 需要 zod，而 profile 安装的 bundle 对 `zod` 的解析路径未能在本环境核实；为避免装上一个加载即失败的插件，v1 用自管 JSON 存储 + 自己折叠事件。后续版本再迁移到 `storageDomain`（带 zod 依赖声明）。
2. **不用 `agent/pre-step` 改写消息**。动态 prompt section 已能覆盖"任务中改进"，且不需要构造 `UserMessage`（`MessageBase` 字段未完全公开），风险更低。
3. **技能默认不自动激活**。技能会进入模型的技能目录，影响面比一段提示词大；保持 candidate，由用户或 agent 通过工具显式 apply。
4. **不做 Client UI**。控制面用一个工具 + 插件详情页承载，避免 slot/theme 的额外验证成本。
5. **反思失败不阻塞任务**。所有反思在 `session/event` 之后异步进行，异常只记录到 run 记录与日志。
6. **Probe 只比较模型行为，不自动重放工具**。完整 executor 探针会重放文件、网络、桌面等副作用，不能作为无人值守的默认行为；v0.2 用同一任务的 baseline/candidate 无工具推理 + composer 做真实行为对照。无实质任务、调用失败或缺少 decision 时一律 fail-closed，候选不自动生效。该边界不等同于上游在专业 benchmark 中的完整 Propose–Probe–Compose。

## 5. 交付物

- `dsh-harness2/`：可安装 bundle（`package.json` + `dsh.bundle.patch` + `cordis.patch.yml` + Host `index.js` + `lib/*` + 中英文 locale + 图标 + 详情文档）。
- `dsh-harness2/test/`：`node:test` 单元测试与 mock-host 端到端测试（模拟事件流 + 假 LLM，验证整条闭环）。
- 本文档。

## 6. 实测记录与边界（2026-12-22）

- `npm test`（Node 24，`node --test test/*.test.js`）：**15/15 通过**。覆盖事件闭环、去重、技能注册、工具全操作、PPC 采纳/改写、探针失败 fail-closed、composer 畸形 JSON、字符串 `"false"` 不得采纳、模型路由/提供商失败降级。
- `npm pack --dry-run --json`：包版本 `0.2.0`，14 个发布文件，包含 `lib/probe.js`；零 npm 运行时依赖。
- 实际插件已通过 `plugin_manager set_plugin` 禁用/启用重载，`application=applied`；真实 `harness_loop status` 返回 `enabled=true, loaded=true, probe.enabled=true, maxCandidates=2`。
- 真实隔离会话先验证不存在 lesson 的负路径，随后执行 `reflect force=true`：一次 manual run 成功，产生 1 个 skill 候选；无工具 baseline/candidate 与 composer 均真实执行，`probe.status=succeeded`，decision `adopt=true, confidence=0.98`。组合后的技能保持 candidate/pending（因为 `autoApply.skills=false`），未被误自动注册；manual run 和 baseline/candidate 输出摘录、decision 均已写入本机 `runs.json`。
- 早前真实手动 run `run_4abb95a0bbc2` 也成功；此前自动 run 已产生并注入 2 条 active lessons。模型限定 temperature 导致的失败已通过默认省略该参数修复。
- 边界：探针是**无工具的模型级行为对照**，没有 ground truth，也不会重放真实工具结果；它不等同于 Harness² 在完整 executor / 专业 benchmark 中的实测。技能仍须人工或 agent 评审；其他插件工具 schema、硬 guardrails、可执行脚本/插件不会被本插件自动改写。

## 7. 更名记录（0.3.0）

- 包名、bundle id、GitHub 仓库与插件索引条目：`dsh-harness-loop` → `dsh-harness2`。
- 工具名：`harness_loop` → `dsh-harness2`（连字符在 DSH 工具名中合法，现有 `mcp__magpie-image__generate_image` 等工具即含连字符）。
- 动态 prompt section：`harness-loop-lessons` → `harness2-lessons`；运行时技能的 `provider` 同步改为 `dsh-harness2`。
- 数据目录不变：`%DSH_PROFILE_DIR%/harness-loop` 或 `~/.dsh-harness-loop`，既有 `lessons.json` / `runs.json` / `cursors.json` 继续生效。
