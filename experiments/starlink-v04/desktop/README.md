# Starlink 桌面

深色的 Mac 桌面页。左侧约 70% 是星球与任务星图，右侧约 30% 是新加坡时间、当前任务、专注计时和今日队列。在装有 Starlink 连接器 0.5.0 的 Chrome 中打开时，可以直接把任务标为完成或撤销完成。工作台里的改动通常在 1–2 秒内出现在桌面上。

## 启动

1. 先运行 `启动本地实验.command`（本机 Starlink，端口 8766），并在 Chrome 打开已登录的 zzz 工作台主页。
2. 在 `chrome://extensions` 重新加载 `browser-connector/`，确认版本为 0.5.0。已配对的连接会保留。
3. 「启动本地实验.command」会同时启动桌面；Starlink 页面右上角有「打开桌面 ↗」。也可以单独双击 `desktop/启动星链桌面.command`。只需要 macOS 自带的 Python 3，不需要 Node.js。页面地址是 <http://127.0.0.1:8771/>。

菜单栏显示「实时 · 可完成」时即可写入。显示「只读」时，「完成」按钮会改为打开工作台。原因可能是没有连接器、尚未配对、来源账号尚未确认，或工作台标签没有打开。

## 操作

- 点星点或队列选中任务，点「完成 ✓」或按 ↩。星点会立刻变金色，并出现 6 秒的「撤销」提示。下一条任务会自动成为当前任务。
- 已完成的任务按钮会变成「撤销完成」。和原工作台一样，撤销后任务恢复为待办，但不会自动回到今日队列。
- 写入失败时，星点恢复原状，并给出原因：未登录、任务已删除、账号变化、操作过快等。
- 其他快捷键：↑↓ 切换任务，空格开始或暂停 25 分钟专注，C 切换白模和写实。拖动可以旋转星图，滚轮调整俯视角度。

## 数据边界

`serve.py` 只监听 127.0.0.1:8771，并校验 Host。它只提供这些：

- 页面本身。
- `/design-view.json`：每次请求时从本机 Starlink 读取，只保留桌面需要的字段（不含备注、链接和原始来源字段）。页面再用星图同一套坐标算法（`task-projection.js` 和 `design-view.js`）投影，结果与 `design-export.cjs` 完全一致。Starlink 未运行时退回 `data/design-view.json`。
- `/extension.json`：已配对扩展的 ID，这不是密钥。

`data/` 下的配对、账号、快照和备注不会被读取或暴露。页面只向连接器发送任务 ID 和 true/false。真正的修改由已登录的工作台标签完成，之后以重新读取的快照为准。

## 验证

- `node --test tests/test_writer.js tests/test_desktop_projection.js` 和 `python3 -m unittest tests.test_desktop_server`：写入器、连接器写入流程、消息校验、页面投影一致性和桌面服务。
- 端到端（合成数据）：使用 Chrome for Testing、未打包的 0.5.0 扩展、真实 `server.py` 和 `desktop/serve.py`，模拟工作台由浏览器路由提供。验证了以下流程：
  - 配对 → 确认 → 已同步。
  - 桌面点「完成」→ `PATCH {"completed":true}` → 本机账本记为 completed → 当前任务切到下一条。
  - 多带一个字段的消息被拒绝。
  - 撤销 → `PATCH {"completed":false}`。
  - 在工作台侧完成任务，1.3 秒后桌面队列更新。
  - toast 里的「撤销」按钮会发出撤销请求。

## 当作桌面壁纸（Plash）

[Plash](https://sindresorhus.com/plash) 可以把网页设成 Mac 桌面壁纸。在 Plash 里添加网址 `http://127.0.0.1:8771/?wallpaper=1`。

壁纸模式下：
- 隐藏页面里的仿菜单栏，因为真实的 macOS 菜单栏会盖在上面。
- 帧率限制在约 30 fps，像素密度最高 1.5 倍，用来省电。
- Starlink 没运行时安静等待，启动后自动显示。
- 不显示「完成」按钮。Plash 用的是 Safari 内核，装不了 Chrome 连接器，所以壁纸只展示、只能计时；要完成任务，请在 Chrome 打开 <http://127.0.0.1:8771/>。

在 Plash 里开启 Browsing Mode 后，可以点星点、切换任务、计时和切换白模。壁纸的数据来自本机服务，所以「启动本地实验.command」需要保持运行。
