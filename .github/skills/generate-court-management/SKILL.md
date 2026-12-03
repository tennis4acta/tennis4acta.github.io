---
name: generate-court-management
description: '为 ACTC 比赛日配置球场实时管理看板与跨项目占用拦截。用户提到球场管理、实时场地状态、派场调度、防止球场重复分配、关联 court_mgt 或调用 /generate-court-management 时使用；工具位于 skills/generate_court_mgt。'
argument-hint: '球场管理 ID、比赛日可用球场及开放时段、关联赛事列表、可选赛程 ID 与管理页路径'
user-invocable: true
---

# 球场实时管理配置与页面接入

## 入口

先读根目录 [AGENTS.md](../../../AGENTS.md)、[scoreboard.md](../../../ai_tools/scoreboard.md) 和 [工具说明](../../../skills/generate_court_mgt/README.md)。系统前端与模板已由 [_includes/court_mgt.html](../../../_includes/court_mgt.html)、[js/court-mgt.js](../../../js/court-mgt.js)、[css/court-mgt.css](../../../css/court-mgt.css) 及 [js/tournament.js](../../../js/tournament.js)（`window.ACTCCourtMgt`）提供；使用 [配置生成与核验工具](../../../skills/generate_court_mgt/generate_court_mgt.js) 接入新比赛日，不要为单个比赛日复制改写共享脚本，也不要引入独立的远程球场锁文件。

## 工作原理与默认约定

1. **单数据源原子同步**：
   - 球场实时管理不新增比分或锁文件，直接复用并聚合当日全部关联项目的 `events/scores/<eventId>.json`。
   - 小组循环赛（`RR|...`）或淘汰赛（`KO|...`）标记 `{ live: true, c: "<court>", t }` 即表示占用该球场；录入完赛比分（含 W/O、RET）或取消进行中时，同一 GitHub API 提交原子覆盖或删除该记录，球场立即释放。
2. **默认内部管理页 + 自动绑定关联赛事（默认行为）**：
   - **页面可见性**：除非用户明确要求公开，管理页默认添加 `robots: noindex, nofollow` 与 `wide: true`，**不在公开赛事页或首页添加管理页入口链接**；管理页顶部自带返回赛事页、查看赛程及各单项比赛页快捷按钮。
   - **联动绑定 `court_mgt`**：默认自动在当日所有关联的 `_data/events/<eventId>.yml` 顶层写入 `court_mgt: "<id>"`（保留注释、分组、种子、`schedule` 和 `rules` 不变）。启用后，裁判在任一单项比赛页点“开赛/改场地”时同样展示固定球场按钮网格，实时拦截跨项目球场占用与同一球员/组合跨场同时比赛冲突。

## 工作流程

1. **确认比赛日输入**
   - 确认唯一球场管理 ID（如 `2026-1122`，小写字母、数字和连字符，不覆盖已有 `_data/courts/<id>.yml`）。
   - 确认当日可用球场列表及开放时段备注（如 `1–6: 8:00AM–4:00PM`、`14–15: 9:30AM–4:00PM`）。
   - 确认当日全部共享这批球场的赛事 ID（`_data/events/<eventId>.yml` 须已存在，若尚未创建先用 `generate-draw` / `generate-tennis-scoreboard`）及其简称（`short`）、配色主题（`a` / `sapphire` / `ruby` / `women`）和比赛页链接（`url`）。
   - 若当日已有 `_data/schedules/<schedId>.json`（见 `generate-court-schedule`），关联 `schedule: "<schedId>"` 与 `schedule_url`，使空闲球场自动提示赛程下一场待打比赛；球场列表须覆盖赛程使用的全部球场。

2. **生成配置、管理页并绑定赛事 YAML**
   - 可与 `generate-court-schedule` 共用同一份规格文件（含 `courts`、`events`、`schedule`），或直接用命令行参数运行：
     ```powershell
     node skills/generate_court_mgt/generate_court_mgt.js --spec tmp/spec.yml --id <cm-id> --page <year>/mgt/court_<slug>.md --permalink /<year>/mgt/court_<slug>/
     ```
   - 如用户明确要求暂不写入各赛事 YAML 的 `court_mgt` 字段，传 `--no-bind-events`；如明确要求管理页允许搜索引擎收录，传 `--public`。
   - 更新已有配置或页面时，先核对影响范围再显式传 `--force`。

3. **保护真实比分与令牌**
   - 仅在赛事 YAML 顶层新增或更新 `court_mgt` 字段不会改变选手姓名、分组顺序或比分键，即使赛事已开赛也安全兼容；但不得改动已开赛项目的选手姓名、组名或 `events/scores/<eventId>.json` 中的真实成绩。
   - 不请求、创建或记录 GitHub PAT 令牌；裁判在浏览器本地登录即可同时在管理页和各单项页共享登录态。

## 验证

```powershell
node skills/generate_court_mgt/generate_court_mgt.js --mode verify --id <cm-id> --page <year>/mgt/court_<slug>.md
node --test skills/generate_court_mgt/generate_court_mgt.test.js
node --test scripts/test-schedule.js
node scripts/test-tournament.js
git diff --check
```

汇报生成的 `_data/courts/<cm-id>.yml`、管理页路径、已绑定 `court_mgt` 的赛事列表及验证结果；明确区分本地算法/模拟验证与真实 GitHub API 写入。实质性变更同步记录到 `workflow.md`。
