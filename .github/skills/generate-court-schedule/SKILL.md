---
name: generate-court-schedule
description: '为 ACTC 网球比赛生成或导入球场赛程表并接入网站赛程页。用户提到排赛程、Excel 赛程草案、场地时段分配、导入赛程 JSON、同步 All Courts / Match List、创建赛程查询页或调用 /generate-court-schedule 时使用；工具位于 skills/generate_schedule。'
argument-hint: '关联赛事 ID、可用球场及开放时段、单场时长/休息间隔、Excel 路径或赛程页位置'
user-invocable: true
---

# 球场赛程编排、导入与页面接入

## 入口

先读根目录 [AGENTS.md](../../../AGENTS.md)、[scoreboard.md](../../../ai_tools/scoreboard.md) 和 [工具说明](../../../skills/generate_schedule/README.md)。优先使用 [现有排程与导入工具](../../../skills/generate_schedule/generate_schedule.js) 与共享模板 [schedule.html](../../../_includes/schedule.html)，不要复制整段赛程表格 HTML，也不要脱离 `roundRobin()` 手工编造轮次顺序。

## 核心约束与模块关联

1. **与分组记分板的强契约**：
   - 赛程仅编排小组循环赛；每位选手/双打组合的完整姓名（含 `&` 与末尾 `[种子号]`）必须与 `_data/events/<eventId>.yml` 中 `groups` 完全一致。
   - 每组各轮对阵必须严格匹配 `js/tournament.js` `roundRobin()` 的轮次：第 $k$ 轮的所有对阵等于 `roundRobin()` 第 $k$ 轮，且前序轮次全部早于后续轮次开始。不得只改“第k轮”文字而不调换对阵。
2. **与记分板默认场地及球场管理的衔接**：
   - 导入赛程快照 `_data/schedules/<id>.json` 后，将关联赛事 `_data/events/<eventId>.yml` 顶层设为 `schedule: "<id>"`，裁判在记分板点小组赛“开赛”时会自动预填赛程场地；若同日启用球场实时管理（`generate-court-management`），管理页也会据此展示空闲球场的“下一场待打提示”。
   - 赛程页（`js/schedule.js`）通过 `window.ACTCTournamentScores` 只读同步**已完赛比分**（不显示 `live` 进行中或现场临时改场；现场改场只写入比分文件，不回写静态赛程表）。

## 工作流程

1. **确认输入与阶段（草案 vs 发布）**
   - 检查关联赛事 `_data/events/<eventId>.yml` 是否已确认分组名单；若尚未分组，先使用 `generate-draw` skill。
   - 确认可用球场编号及各场开放/关闭时段（如 `Court 1–6 8:00AM–4:00PM`、`Court 14–15 9:30AM–4:00PM`）、各项目允许使用的球场池、每场预计时段（默认 30 分钟）、同一球员最小休息间隔（默认至少间隔 1 个时段），以及是否先生成 Excel 草案待主办方确认后再发布网站赛程。
   - 若某项目分配的球场数少于单组单轮同时比赛场数（例如 4 人组单轮 2 场但仅给 1 片球场，或 3 片球场紧凑排 4 人组），在确认允许跨时段拆分同轮比赛后，为该项目设置 `split_rounds: true`。

2. **生成 Excel 赛程草案（`--mode draft`）**
   - 编写规格文件（如 `tmp/<slug>_schedule_spec.yml`），运行：
     ```powershell
     node skills/generate_schedule/generate_schedule.js --mode draft --spec tmp/spec.yml --xlsx make_draw/<year>/<slug>_draft.xlsx
     ```
   - 工具自动生成 `All Courts`（时间×球场矩阵，含项目底色与 `起可用` / `场地已关闭` 提示）、`Match List`、`Group Assignments` 和 `Notes` 四个工作表。若主办方尚未确认发布，到此暂停并汇报草案统计，**不提前改写公开赛程页**。

3. **从确认/人工微调后的 Excel 导入并接入网站（`--mode import`）**
   - 主办方常直接在 Excel 的 `All Courts` 调整场地或时段而不改 `Match List`。默认 `--sheet auto` 会在两表不一致时报错提醒；确认以 `All Courts` 为准时，使用 `--sheet all-courts --sync-workbook` 一并同步工作簿内的派生工作表并导出 JSON：
     ```powershell
     node skills/generate_schedule/generate_schedule.js --mode import --spec tmp/spec.yml --xlsx make_draw/<year>/<slug>_draft.xlsx --sheet all-courts --sync-workbook --bind-events --page <year>/schedule/<slug>.md --permalink /<year>/schedule/<slug>/
     ```
   - 如只需一次性生成草案并发布，可使用 `--mode full`。
   - 新建赛程页优先通过 `{% include schedule.html id="<id>" back_url="..." back_label="..." %}` 挂载（页面 front matter 设 `wide: true`）；按需在赛事总览页、各单项比赛页或首页 `_data/tournament.yml` `announcements` 添加赛程入口链接。

4. **保护已开赛数据**
   - 默认不覆盖已存在的 `.xlsx`、`.json` 或 `.md`（更新已有草案/快照时须确认后显式传 `--force`）。
   - 已开赛项目不要随意改动选手姓名或分组名单顺序；赛前发生退赛或换人时，须同步更新赛事 YAML、Excel 工作簿与 `_data/schedules/<id>.json` 快照，确保双向差集为 0。

## 验证

```powershell
node skills/generate_schedule/generate_schedule.js --mode verify --id <schedule-id>
node --test skills/generate_schedule/generate_schedule.test.js
node --test scripts/test-schedule.js
node scripts/test-tournament.js
git diff --check
```

若同日已配置球场实时管理（`_data/courts/<cm-id>.yml`），一并确认赛程使用的全部球场均已包含在球场管理配置中。完成后同步更新 `workflow.md`（若修改了共享组件或规则约定，同时更新 `ai_tools/scoreboard.md`）。
