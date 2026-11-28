# 在页面或桌面设计中使用真实待办

Starlink 保留本机工作台的真实记录。桌面应用、设计原型或其他本地工具可以使用一份字段较少的 JSON。它和星图页面共用坐标算法，完成和撤销都沿用同一个 `id`。在设计工具中用这个 ID 关联清单、选择状态和星点，重名任务也能区分。

## 取得数据

先打开已配对的本机 Starlink。在这个源码目录用 Node.js 22 或更新版本运行：

```sh
node design-export.cjs
```

在设计工具中打开 `data/design-view.json`。要让文件跟随工作台变化，运行 `node design-export.cjs --watch`，让设计工具在文件更新后重新读取。脚本每 30 秒从本机读取一次并整体替换文件。工作台到 Starlink 也有独立的读取间隔。停止脚本可按 Control-C。若服务读取失败，已有文件保留。

下载代码后的空实例没有个人任务。要读取一台已经在运行的 Starlink，直接运行导出命令即可。导出器固定读取同一台电脑的 `http://127.0.0.1:8766/api/view?mode=real`。网页原型可以通过本地文件选择器导入 JSON，桌面应用可以监听该文件。服务保持原有访问控制。`data/` 已被 Git 忽略，文件里的标题和评分属于使用者。

## 字段和显示

| 字段 | 在设计中怎样使用 |
| --- | --- |
| `snapshotAt` / `exportedAt` | 分别是视图的来源快照时间和生成设计文件的时间。源站在线状态要在 Starlink 的“最近成功读取”处确认。 |
| `todaySgt` / `timezone` | 日期偏移使用导出时的新加坡日期。 |
| `tasks[].id` / `title` | 以稳定 ID 匹配记录，标题用于显示。 |
| `status` / `present` / `scheduledToday` | 可据此生成待办、完成及今日清单。已删记录和当前快照已缺席的记录可以在默认视图里隐藏。 |
| `completedAt` / `updatedAt` | 保留源记录中的时间。撤销后完成时间可以为空。 |
| `displayDate` / `displayDateNeedsReview` | 单独确认的任务日期及其复核标记，未知日期为空。 |
| `assessment` / `firstAssessment` | 当前本地业务评分／首次本地确认。包含分类、U/I/B、修订号与确认时间。未知为空。 |
| `assessmentNeedsReview` | 评分依据变化时提示复核。 |
| `star` | 可入图时提供主轨道、分类角、最终半径、角度和三维坐标；`lit=true` 显示金色，`false` 显示蓝色。`star=null` 时保留该行在清单中的真实状态，不生成坐标。 |

轨道、日期和评分的具体判定见[规则与算法](SCORING_AND_LEARNING_RULES.txt)。导出器只提取上述清单和显示字段。它不导出账号字段、配对凭据、原始快照历史、备注字段或链接字段。标题及带有来源命名空间的稳定 ID 仍是私人数据。
