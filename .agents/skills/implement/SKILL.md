---
name: implement
description: >-
  Use this skill when the user approves a change under spec/changes/ and asks
  to build, execute, or implement it. Drives vertical-slice TDD implementation
  against tasks.md, then dispatches independent fresh-context subagents for
  two-axis black-box verification before presenting human-readable evidence.
---

# Implement（垂直切片施工与独立裁判黑盒验收）

依据已获用户批准的 `spec/changes/<需求名>/` 施工单完成编码与自测，并唤起独立的裁判 Subagent 进行无情黑盒实测。**在用户明确验收通过之前，严禁修改活体主库 `spec/specs/` 或擅自执行归档。**

## 执行步骤

### 1. 读取契约与红线自检

1. 定位目标 `spec/changes/<change-slug>/`（若有多个在途变更且指代不明，先向用户确认）。
2. 完整阅读：
   - [spec/OVERVIEW.md](../../../spec/OVERVIEW.md)（确保代码命名严格对齐领域词典）
   - [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md)（锁定技术栈白名单、架构禁区与品味要求）
   - 本次变更的 `proposal.md`、`specs/**`、`tasks.md`（及 `design.md` 如有）
   - [references/engineering-discipline.md](./references/engineering-discipline.md)（深模块接缝与 TDD 反模式守则）
3. **红线拦截**：施工过程中若发现必须引入 `CONSTITUTION.md` 白名单之外的新第三方依赖，或实际约束迫使外部行为偏离 `specs/**`，**立即暂停施工向用户请示**，不得擅自绕过。

### 2. 按 `tasks.md` 垂直切片驱动红绿循环

从 `tasks.md` 第一个未勾选（`- [ ]`）切片开始，逐条推进：

1. **红 → 绿（Red → Green）**：在模块公共接缝（Seam）处先编写验证外部行为的失败测试，再写恰能使其通过的最小实现，不提前堆砌投机性代码。
2. **确定性自检**：运行该切片对应的自动化测试、类型检查与 Linter，确保全绿且未破坏既有测试。
3. **即时打卡**：验证通过后，立即将 `tasks.md` 中对应条目更新为 `- [x]`（便于用户随时打开 `tasks.md` 查看真实进度）。

### 3. 运动员与裁判隔离：唤起独立双轴验收 Subagent

当 `tasks.md` 全部 `[x]` 且全量测试/类型检查/Lint 通过后，阅读 [references/verification-axes.md](./references/verification-axes.md)，使用 `invoke_subagent` 启动**全新干净上下文的独立裁判 Subagent**（开启两个并行子 Agent，分别负责两根审查轴，互不干扰）：

- **禁止喂入主观辩解**：只向裁判传递 `spec/CONSTITUTION.md`、`spec/changes/<change-slug>/` 路径、以及本次改动的 Git 范围/工作区状态，不要传入你写代码时的心路历程。
- **轴 A —— Spec 契约与黑盒实测裁判**：逐条核对 `changes/<slug>/specs/**` 的每个场景，**必须真实运行程序/CLI/端到端测试脚本拿实际输出取证**（未真实运行而仅靠读代码推断的放行一律无效），排查漏做、做错、越界加戏（Scope Creep）及老功能回归。
- **轴 B —— 宪法合规与架构质量裁判**：核对依赖白名单、架构红线、品味准则及代码坏味道基线（浅模块透传、假测试、Mock 漂移等）。

若任一裁判返回实锤缺陷（附复现命令与输出），主 Agent 必须修复并重新派独立裁判复验，直至实锤问题清零。

## 完成标准与停止边界（Gate 2 面向管理员的实测交付汇报）

向用户输出一份**简洁、零代码 Diff 废话的人话验收凭证**：

1. **Spec 逐项实测结果**：对照本次规格的核心行为场景，用大白话汇报实测验证方式与真实运行输出（或可供用户直接体验的一条命令/入口）。
2. **双轴裁判结论**：明确汇报独立裁判在“Spec 实测轴（含老功能回归）”与“宪法合规轴”的核验结果。
3. **残余边界自白**：如实说明是否存在无法本地自动化覆盖、需用户亲自点看确认的外部环境边界（若无则写“无”）。

**汇报完毕立即停止**，等待用户做出“验收通过（进入 `archive`）”或“打回修改（触发 `correct`）”的裁决。
