# 球场赛程生成与导入校验工具

根据已生成的赛事配置（`_data/events/<id>.yml`）和球场开放时段，生成 Excel 球场赛程草案（`.xlsx`），或将确认/微调后的工作簿导入为网站赛程快照（`_data/schedules/<id>.json`），接入 `{% include schedule.html %}` 页面并回填各赛事 YAML 的 `schedule` 字段。

开发与更改记录见 [workflow.md](../../workflow.md)，统一记分板与赛程规格见 [scoreboard.md](../../ai_tools/scoreboard.md)。

## 能力概览

1. **草案自动排程（`--mode draft`）**：
   - 读取多个赛事 `_data/events/<id>.yml` 的 `groups`，使用与 `js/tournament.js` 完全一致的 `roundRobin()` 算法生成各组各轮对阵。
   - 按各球场开放/关闭时段、各项目可用球场池、单场时段长度（默认 30 分钟）和同一球员最小休息间隔（默认至少间隔 1 个时段）自动编排。
   - 输出包含 `All Courts`（时间×球场矩阵，含主题底色及 `起可用` / `场地已关闭` 提示）、`Match List`、`Group Assignments`、`Notes` 四个工作表的 `.xlsx` 草案。
2. **Excel 导入与一致性校验（`--mode import`）**：
   - 支持任意球场编号与项目简称映射（通过 `--spec` 或 `--events` 提供），不绑定特定年份或固定场地数。
   - 自动比对 `All Courts` 与标准表头 `Match List`：若主办方在 Excel 中手动调整了 `All Courts` 而未改 `Match List`，默认 `auto` 模式会立即提示差异；指定 `--sheet all-courts --sync-workbook` 会以 `All Courts` 为准同步更新派生工作表并导出 JSON。
   - 强校验全部球员姓名（含 `[种子号]` 与双打 `&`）、零同场冲突、休息间隔，以及每组各时段对阵必须严格匹配 `roundRobin()` 的轮次顺序。
   - 可选 `--bind-events` 为关联赛事 YAML 写入顶层 `schedule: "<id>"`（保留原有注释、分组与规则），可选 `--page` 生成挂载 `{% include schedule.html %}` 的赛程页面。
3. **一键全流程（`--mode full`）** 与 **独立核验（`--mode verify`）**。

## 排程规格文件示例（`spec.yml`）

```yaml
id: "2027-doubles"
title: "2027 年双打赛程"
slot_minutes: 30
rest_slots: 1
day_start: "8:00AM"
day_end: "4:00PM"
back_url: "/2027/doubles/"
back_label: "返回双打赛事页"
courts:
  - { id: 1, open: "8:00AM", close: "6:00PM" }
  - { id: 2, open: "8:00AM", close: "6:00PM" }
  - { id: 3, open: "8:00AM", close: "4:00PM" }
  - { id: 4, open: "8:00AM", close: "4:00PM" }
  - { id: 14, open: "9:30AM", close: "4:00PM" }
events:
  - id: "2027-doubles-a"
    short: "男A双"
    theme: "a"        # 可选：a | sapphire | ruby | women
    courts: [1, 2]
  - id: "2027-doubles-womens"
    short: "女双"
    theme: "women"
    courts: [3, 4]
```

## 常用命令

从仓库根目录运行：

```powershell
# 1. 仅生成 Excel 赛程草案（供主办方在 Excel 中审阅或微调）
node skills/generate_schedule/generate_schedule.js --mode draft --spec tmp/spec.yml --xlsx make_draw/2027/doubles_draft.xlsx

# 2. 主办方确认（或在 All Courts 微调）后，同步工作表、导出 JSON 快照、绑定赛事 YAML 并生成页面
node skills/generate_schedule/generate_schedule.js --mode import --spec tmp/spec.yml --xlsx make_draw/2027/doubles_draft.xlsx --sheet all-courts --sync-workbook --bind-events --page 2027/schedule/doubles.md --permalink /2027/schedule/doubles/

# 3. 无 spec 文件时，直接用 --events 映射导入已有 Excel
node skills/generate_schedule/generate_schedule.js --mode import --xlsx make_draw/2027/doubles_draft.xlsx --id 2027-doubles --events "男A双=2027-doubles-a:a,女双=2027-doubles-womens:women" --sheet all-courts

# 4. 校验已发布的赛程快照与赛事配置是否对齐
node skills/generate_schedule/generate_schedule.js --mode verify --id 2026-doubles
```

## 安全与约束

- 默认拒绝覆盖已存在的 `.xlsx`、`_data/schedules/<id>.json` 和页面 `.md`；确认需要覆盖更新时显式传入 `--force`。
- 公开赛程仅编排和展示小组循环赛；淘汰赛对阵与现场球场调度由记分板（`js/tournament.js`）及球场实时管理（`js/court-mgt.js`）承接。
- 已开赛项目不要随意改动选手姓名或分组顺序，否则会导致已有比分或赛程匹配失效。

## 测试

```powershell
node --test skills/generate_schedule/generate_schedule.test.js
node --test scripts/test-schedule.js
```
