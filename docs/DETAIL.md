Harness Loop 把 Harness² 的「反思 → Propose → Probe → Compose → 经验 → 再注入」闭环搬进 DSH：
每个有效回合结束后，插件用当前模型（可独立配置）对真实轨迹做一次结构化反思，
再从最后一个实质任务运行 baseline 与候选经验的无工具模型级对照，由 composer 按行为差异决定采纳或待审。
通过门槛的文本经验进入后续 system prompt；技能经验经评审后注册为运行时技能。
附带 harness_loop 工具用于查看状态、手动反思、评审与停用经验。数据全部保存在本机，反思或探针失败不影响正常任务。
注意：Probe 是行为对照，不会在完整 executor 中重放工具，也不等同于上游专业 benchmark 的完整实验。
