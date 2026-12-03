# 球场实时管理配置与页面生成工具

为比赛日生成球场实时管理配置（`_data/courts/<id>.yml`）、挂载内部管理页（默认 `robots: noindex, nofollow`，使用 `{% include court_mgt.html %}`），并自动为同日关联赛事 YAML 写入 `court_mgt: "<id>"`，启用跨项目球场占用锁与球员冲突拦截。

开发与更改记录见 [workflow.md](../../workflow.md)，统一技术规格见 [scoreboard.md](../../ai_tools/scoreboard.md)。

## 默认约定

1. **单数据源复用**：运行时直接聚合读写各关联项目的 `events/scores/<eventId>.json`，不创建独立球场锁文件。
2. **默认内部管理页**：生成管理页时默认写入 `robots: noindex, nofollow` 与 `wide: true`，不在公开赛事页插入入口按钮（除非显式传入 `--public` 或由组织者要求公开展示）。
3. **默认联动绑定关联赛事**：自动在所有关联的 `_data/events/<eventId>.yml` 顶层写入 `court_mgt: "<id>"`（保留注释、分组、种子、`schedule` 和 `rules` 不变；仅写入顶层 `court_mgt` 不会影响任何已有比分键）。如暂不绑定可传 `--no-bind-events`。
4. **球场覆盖核验**：若关联了 `schedule`（如 `2026-doubles`），工具会校验 `_data/courts/<id>.yml` 中的球场集合完整覆盖赛程快照中的所有球场。

## 输入规格示例（可与 `generate_schedule` 共用同一份 `spec.yml`）

```yaml
court_mgt_id: "2027-1121"
court_mgt_title: "2027年11月21日 双打球场管理"
date_text: "2027年11月21日（周日）"
back_url: "/2027/1121/"
back_label: "返回双打赛事页"
schedule: "2027-doubles"
schedule_url: "/2027/schedule/doubles/"
schedule_label: "查看双打赛程"
courts:
  - { id: 1, open: "8:00AM", close: "6:00PM" }
  - { id: 2, open: "8:00AM", close: "6:00PM" }
  - { id: 14, open: "9:30AM", close: "4:00PM" }
events:
  - id: "2027-doubles-a"
    label: "男子双打 A级别"
    short: "男A双"
    theme: "a"         # a | sapphire | ruby | women
    url: "/2027/matches/doubles_a/"
  - id: "2027-doubles-womens"
    label: "女子双打"
    short: "女双"
    theme: "women"
    url: "/2027/matches/womens_doubles/"
```

## 常用命令

从仓库根目录运行：

```powershell
# 1. 由规格文件生成 _data/courts/<id>.yml、创建内部管理页并自动绑定各赛事 YAML 的 court_mgt 字段
node skills/generate_court_mgt/generate_court_mgt.js --spec tmp/spec.yml --page 2027/mgt/court_1121.md --permalink /2027/mgt/court_1121/

# 2. 直接通过命令行参数生成（无需 spec 文件）
node skills/generate_court_mgt/generate_court_mgt.js --id 2027-1121 --title "2027年11月21日 双打球场管理" --schedule 2027-doubles --courts "1=8:00AM–6:00PM,2=8:00AM–6:00PM,14=9:30AM–4:00PM" --events "2027-doubles-a|男A双|a|/2027/matches/doubles_a/,2027-doubles-womens|女双|women|/2027/matches/womens_doubles/" --page 2027/mgt/court_1121.md --permalink /2027/mgt/court_1121/

# 3. 独立核验已有球场管理配置、关联赛事绑定及页面挂载
node skills/generate_court_mgt/generate_court_mgt.js --mode verify --id 2026-1122 --page 2026/mgt/court_1122.md
```

## 测试

```powershell
node --test skills/generate_court_mgt/generate_court_mgt.test.js
node --test scripts/test-schedule.js
node scripts/test-tournament.js
```
