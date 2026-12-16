---
name: grill
description: >-
  Use this skill when the user proposes a new feature, idea, requirement change,
  bug report, or foundational constitution setup, or explicitly asks to "grill"
  or interview them before planning. Interviews the user round-by-round along a
  decision tree while checking conflicts against existing specs.
---

# Grill（需求决策树采访与冲突排查）

通过多轮聚焦提问与用户对齐意图，消除所有隐含假设。**本阶段只做调查与对话采访，不创建 `spec/changes/` 施工单，不改写 `spec/specs/` 现行能力文档，不编写任何业务代码。**

## 执行步骤

### 1. 先查事实（查事实归 AI，做决定归用户）

发问前静默完成背景摸底，严禁向用户询问能从仓库或环境中直接查到的事实：

1. 读取 [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) 与 [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md)，掌握全局术语词典、技术栈红线与现行能力目录地图。
2. 按能力地图读取与当前话题相关的 `spec/specs/<业务域>/<能力名>.md`，以及 `spec/changes/` 下是否有正在进行的关联变更。
3. 若涉及现有代码行为或外部依赖事实，自行检索核实（调研范围较大时派发只读 `research` subagent，保持主对话上下文干净）。

### 2. 第一时间亮出冲突与术语歧义

- **规则冲突**：若用户诉求与 `CONSTITUTION.md` 红线或 `spec/specs/` 已有行为冲突，第一轮提问必须明确指出冲突条款并请用户拍板取舍（保留旧规则、修改旧规则、还是调整本次诉求）。
- **术语对齐**：若用户使用了 `OVERVIEW.md` 词典中 `_Avoid_` 标记的禁用同义词，或引入了含糊的多义词，主动指出并提议标准术语。

### 3. 按决策树前沿（Frontier）分轮提问

将待决问题映射为一棵决策依赖树：

- **只问当前前沿（Frontier）**：每一轮只提出“前置决策已拍板、现在即可回答”的那批问题（每轮控制在 1~4 个核心问题）；依赖本轮答案才能展开的下游问题留到下一轮。
- **每题附带推荐方案**：使用以下清晰编号格式，措辞上让用户只需回复“1 同意，2 选 B”即可快速推进：

```markdown
❓ **Q1 - <问题标题>**：<简明说明背景、边界或可选分支的利弊>
➡️ **推荐**：<你的明确推荐方案及一句话理由>

---

❓ **Q2 - <问题标题>**：<...>
➡️ **推荐**：<...>
```

- 每收到一轮回答，重新计算决策树前沿，继续追问新解锁的边界条件、异常流与产品品味取舍。

### 4. 全局词典与宪法的即时沉淀（仅限全局约定）

- 当采访对象本身就是“项目初始化立宪”或对话中敲定了全新的**全局核心术语 / 顶层宪法红线**时，在用户明确同意后可实时更新 `spec/OVERVIEW.md`（词典与定位）或 `spec/CONSTITUTION.md`。
- 除此之外的所有具体业务需求，一律停留在对话决策记录中，留待下一阶段落盘。

## 完成标准与停止边界

当决策树前沿清空（所有核心行为、异常边界、冲突取舍均已由用户明确拍板，无静默脑补假设）时：

1. 用精炼的要点列表复述本次已敲定的核心决策清单。
2. 明确停手并询问用户：**“以上需求边界已全部对齐，是否进入 `spec` 阶段生成本次变更方案与任务单？”**（必须等待用户下一条消息确认，不得在同一轮自动生成施工单）。
