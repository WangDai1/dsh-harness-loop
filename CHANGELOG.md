# Changelog

## 0.3.0 - 2026-12-22

- 包名、仓库与插件条目由 `dsh-harness-loop` 更名为 `dsh-harness2`。
- 管理工具由 `harness_loop` 更名为 `dsh-harness2`；动态 prompt section 更名为 `harness2-lessons`。
- 经验数据目录保持 `%DSH_PROFILE_DIR%/harness-loop` 或 `~/.dsh-harness-loop` 不变，升级不会丢失既有经验。
- 自定义插件索引改为发布 `dsh-harness2` 0.3.0，并指向新的 Git 提交。

## 0.2.0 - 2026-12-22

- 基于真实 DSH 会话事件实现自动反思与跨任务经验库。
- 实现无工具模型级 Propose–Probe–Compose，对照 baseline 与最多两个候选。
- 新增动态 system prompt 经验注入和经评审的运行时技能注册。
- 新增 `harness_loop` 管理工具、JSON 持久化、游标、冷却和失败降级。
- 修复模型特定 temperature 参数兼容问题；默认不发送 temperature。
- Composer 缺失决策、畸形 JSON 或探针失败时 fail-closed。
- 探针任务提取会忽略模型与推理档位切换通知，避免把运行时元数据当成用户任务。
- 15 项自动化测试通过，并完成真实隔离会话闭环验证。

## 0.1.0 - 2026-12-22

- 初始任务级反思、经验存储、提示词注入和技能候选实现。
