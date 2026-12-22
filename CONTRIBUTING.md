# Contributing

感谢贡献 dsh-harness-loop。

## 提交变更

1. Fork 并创建功能分支。
2. 保持插件零 npm 运行时依赖、纯 ESM，并只使用 DSH 公开插件契约。
3. 为行为变更添加 `node:test` 测试，尤其是解析、失败降级和自动采纳路径。
4. 运行 `npm test` 与 `npm pack --dry-run`。
5. 不提交 `lessons.json`、`runs.json`、`cursors.json`、会话轨迹、凭据或本机绝对路径。
6. 在 Pull Request 中说明行为变化、验证证据以及仍未验证的边界。

## 安全要求

- Probe 默认保持无工具，不得在未明确告知用户的情况下改成自动重放真实工具。
- 反思、Probe 或 Compose 失败必须 fail-closed：不得因此自动激活候选经验。
- 不自动修改其他插件的工具 schema、硬 guardrails 或可执行代码。

本项目使用 Apache-2.0；提交贡献即表示同意按同一许可证发布。
