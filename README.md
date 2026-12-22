# dsh-harness2

[![Tests](https://github.com/WangDai1/dsh-harness2/actions/workflows/test.yml/badge.svg)](https://github.com/WangDai1/dsh-harness2/actions/workflows/test.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

把 [google-research/harness2](https://github.com/google-research/harness2) 的核心思想——**单个 harness 从自身真实会话轨迹中反思、学习、积累可复用知识**——移植为 DeepSeek Harness（DSH）原生 Host 插件。

零 npm 依赖，纯 ESM，只使用 DSH 公开插件契约（`llm` / `systemPrompt` / `session/event` / `tools` / `skills`）。

> A zero-dependency DeepSeek Harness plugin that reflects on real session trajectories, compares candidate improvements with model-only Propose–Probe–Compose checks, and carries reviewed lessons into future prompts and runtime skills.

## 要求

- DeepSeek Harness `>=0.3.0-rc.4`
- Node.js `>=22`（开发与测试）
- 一个可通过 DSH `ctx.llm.stream` 调用的文本模型

## 闭环

```
会话事件(session/event, turn/end)
   → 轨迹提取(usage/tool-attempt/user-message，截断 24k 字符)
   → 反思(ctx.llm.stream，同一模型或独立小模型，JSON 契约 + 本地校验)
   → Propose：候选经验(prompt/collaboration/tool-guidance/skill，带证据)
   → Probe：同一实质任务上运行一次 baseline + 最多 2 个候选的**无工具模型级对照**
   → Compose：比较行为差异，可合并/改写候选，决定 adopt 或继续待审
   → 变更集(lessons.json + runs.json 中的探针输出摘录、采纳理由)
   → 应用
       · 文本经验：探针采纳且双方置信度达标(≥0.6)才自动进入后续 system prompt
       · 技能经验：候选态，经评审后注册为运行时技能(默认不自动)
   → 下一轮会话注入(systemPrompt.section 动态段，含候选改进提示)
   → dsh-harness2 工具：模型或人可 status/reflect/list/read/apply/deactivate/reject
```

## 安装

先克隆仓库：

```bash
git clone https://github.com/WangDai1/dsh-harness2.git
```

再在 DSH 会话中（需要管理员权限）：

```
plugin_manager install_bundle → target: /path/to/dsh-harness2
```

或用 CLI 安装任意等价目录/打包后的 `.tgz`。安装后在「插件」列表可见 **Harness²**。

## DSH 插件市场

本仓库同时发布 format 1 自定义插件索引。启用 DSH 的 **Custom plugin indexes** 后，在「插件 → Discover」中添加：

```text
https://raw.githubusercontent.com/WangDai1/dsh-harness2/main/index.json
```

即可浏览并安装 **Harness²**。市场条目使用固定 Git 提交作为安装源，不会随 `main` 分支自动变更；索引格式见 [index.json](index.json)。

## 快速使用

正常进行任务即可；有效回合结束后插件会自动反思。也可以在会话中要求：

```text
调用 dsh-harness2，action=status
调用 dsh-harness2，action=reflect，force=true
调用 dsh-harness2，action=list，status=candidate
```

`apply` 会激活指定 lesson；`deactivate` 会停用；`reject` 会拒绝。技能候选默认必须显式 `apply` 后才会注册。

## 配置（cordis.patch.yml 的 config）

```yaml
config:
  enabled: true
  # dataDir: 默认 %DSH_PROFILE_DIR%/harness-loop，未设置时为 ~/.dsh-harness-loop
  #          （目录名沿用旧称以保持数据兼容，重命名为 dsh-harness2 后经验不丢失）
  reflection:
    enabled: true
    minEvents: 6            # 轨迹太短不反思
    cooldownMs: 120000      # 每个会话两次反思的最小间隔
    maxTranscriptChars: 24000
    maxProposals: 3
    provider: ''            # 留空 = 用会话当前模型
    model: ''
    maxTokens: 2048
    temperature: null          # 默认不发送；仅少数需要指定温度的模型才填写数值
    timeoutMs: 120000
  probe:
    enabled: true           # Propose→Probe→Compose；关闭后退回纯置信度自动应用
    maxCandidates: 2        # 每次反思的 baseline + 2 个候选 + composer 调用成本
    maxOutputChars: 4000
    maxTokens: 2048
    timeoutMs: 120000
  injection:
    enabled: true
    maxLessons: 6
    maxLessonChars: 700
    includePending: true
  autoApply:
    prompt: true            # 文本经验自动生效
    skills: false           # 技能必须评审后才注册
    minConfidence: 0.6
```

修改 config 后在插件列表中禁用再启用（或 `set_plugin enabled:true`）触发重组成。

## 数据与隐私

- 所有经验保存在本机 `dataDir`：`lessons.json`（版本化、证据、历史）、`runs.json`（最近 200 次反思）、`cursors.json`（每会话进度）。
- 反思会把当前会话轨迹发送给**会话当前使用的模型提供商**（或你显式配置的 provider/model）。这与正常对话走的是同一通道，不引入新的外发路径。
- Probe 会把提取出的实质任务和候选经验发给同一模型做对照；它不开放工具、不会执行文件/网络/桌面操作。无实质任务或探针失败时，候选保持待审，不会自动生效。
- `origin: 'side'` 的旁路会话不参与反思；反思失败只记录到 `runs.json`，不会阻塞或打断正常任务。

## 自我评审通道

反思产生、但未达自动应用阈值的提案会进入会话的 pending 集合，并作为「候选改进」注入下一条 system prompt。模型可调用 `dsh-harness2` 工具查看证据并 apply/reject；你也可以直接让它「反思一下当前会话」（`action=reflect`）。

## 开发验证

```bash
npm install --ignore-scripts
npm test
```

也可以直接运行：

```bash
node --test test/*.test.js
```

测试覆盖：事件驱动闭环 + 去重强化、Propose→Probe→Compose 采纳门槛、插件注册 + 工具全操作 + 技能注册/注销、旁路与低信息轨迹跳过、解析容错、无模型路由/提供商失败的降级记录。

已知边界：Probe 是无工具的模型级行为对照，不等同于 Harness² 在完整 executor 中重跑专业 benchmark；尚无 `storageDomain` / `sessionProjections` 集成（纯 JSON 存储）；无 Client 面板；运行时技能与内置/Plugin 技能同名时按 DSH first-wins 规则跳过并告警。

## 贡献与许可证

欢迎提交 Issue 和 Pull Request，参见 [CONTRIBUTING.md](CONTRIBUTING.md)。架构与实测边界见 [docs/DESIGN.md](docs/DESIGN.md)。

本项目使用 [Apache License 2.0](LICENSE)，与上游 Harness² 的许可证一致；它是独立适配实现，并非 Google 官方 DSH 插件。
