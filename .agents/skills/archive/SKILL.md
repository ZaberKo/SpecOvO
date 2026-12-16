---
name: archive
description: >-
  Use this skill ONLY after the user explicitly accepts and approves the
  delivered results from implement, or asks to "archive" / finalize a completed
  change. Merges delta specs into living spec/specs/, updates OVERVIEW.md, and
  archives the change folder.
---

# Archive（验收后合入活体主库并归档）

在用户明确验收通过后，将本次变更的行为契约正式合入 `spec/specs/` 活体主库，使主库始终 100% 反映当前已交付代码的真实全貌。

## 执行步骤

### 1. 核验归档前置条件

1. 确认目标 `spec/changes/<change-slug>/` 已获用户明确验收通过。
2. 检查其 `tasks.md` 中所有复选框是否均已完成（`- [x]`）。若仍有未完成项，先向用户指出并确认是否继续，不得静默忽略。

### 2. 1:1 镜像合并至活体主库 `spec/specs/`

遍历 `spec/changes/<change-slug>/specs/<业务域>/<能力名>.md` 中的每一个增量文件，同步更新主库同路径文件 `spec/specs/<业务域>/<能力名>.md`：

- **全新能力（主库文件尚不存在）**：创建 `spec/specs/<业务域>/<能力名>.md`，写入完整的现行规格（去除“本次新增”等施工期临时字样，使其直接呈现为干净的现行说明书）。
- **修改已有能力（主库文件已存在）**：先完整阅读主库原文件，将增量文件中的“新增规则”“修改规则”“删除规则”精准融合进主库对应章节，完整保留未触碰的既有规则与场景。合并后的主库文档必须像从头写就的现行文档一样整洁，不堆叠历史变更日志。
- **能力退役**：仅当该能力的全部规则均被删除且 `proposal.md` 明确声明废弃该能力时，才移除对应主库文件。

### 3. 更新总纲能力地图

检查 [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) 的 `## 3. 能力目录地图 (Capability Map)`：
- 若本次新增、重命名或退役了能力文件，或职责摘要发生变化，同步更新地图中的目录索引链接与一句话说明。

### 4. 无损归档与版本提交

1. 将 `spec/changes/<change-slug>` 移动至 `spec/changes/archive/<YYYY-MM-DD>-<change-slug>`（优先使用 `git mv` 保留完整历史轨迹；若目标归档目录重名则报错停手，严禁覆盖或删除历史文件）。
2. 运行一次快速状态与测试检查确认工作区干净无误，创建一条清晰的 Git Commit 记录本次交付与主库同步。
3. 用简明两三句话向用户汇报已更新的主库文件链接与归档位置。
