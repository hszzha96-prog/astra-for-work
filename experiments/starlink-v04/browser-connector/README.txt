Starlink — Chrome 连接器 0.5.0（读取 + 完成状态写入）
本发布源码包不含真实待办、评分、配对码或运行时授权。使用者需自行安装连接器并正常登录原站。

0.5.0 新增：完成状态写入
本机桌面页 http://127.0.0.1:8771 可以请求「完成」或「撤销完成」。这是连接器唯一的写操作，其余编辑仍在原工作台进行。
• 入口：manifest 的 externally_connectable 只匹配 http://127.0.0.1:8771/*。后台只接受两种消息：{type:'STATUS'} 和 {type:'SET_COMPLETED', taskId, completed}，多一个字段即拒绝；来源必须是该页的顶层框架。
• 条件：已配对、来源账号已在本机确认、最近一次状态为 synced；每次写入前先 POST /api/bridge/check 确认本机授权仍有效（撤销后立刻停写）。一次只写一条，每分钟最多 12 次。
• 执行：后台把请求交给已选定的工作台标签。source-writer.js 先用固定 GET 读取，确认任务存在、未删除、属于已确认账号；状态已一致则不写。然后只发送 PATCH https://zzz-to-do.hszzha96.chatgpt.site/api/tasks/{id}，正文固定为 {"completed":true|false}，credentials:same-origin、redirect:error，并核对返回的任务 ID、账号和完成状态。
• 回写：成功后立即重新读取并发送快照，本机账本以快照为准，不以页面的乐观显示为准。桌面页通过同一 externally_connectable 长连接收到「已同步」提示后重新读取视图，不经端口传任务内容。
• 撤销完成与原工作台一致：恢复为待办，但不会自动回到今日队列。
• 这一保证来自扩展代码，不是源站签发的受限令牌；修改扩展源码会改变它。

用途与启用
读取部分不变：连接器读取固定 GET /api/tasks，发送到本机 Starlink，不读取其他应用状态。
1. 启动本实验的本机服务，打开 http://127.0.0.1:8766/。
2. 在 Chrome 120 或更新版本的 chrome://extensions 加载本 browser-connector 目录；已有扩展升级需用户手动重载。本开发过程未更改浏览器配置。
3. 在本机生成新的一次性配对码；需要重启恢复时选择“记住这台电脑”。将码输入扩展弹窗。
4. 在 Chrome 正常登录 https://zzz-to-do.hszzha96.chatgpt.site/。首次需要回到本机确认来源账号；202表示等待确认，200才表示快照同步成功。
5. 已配对时不用再次提交已消费的码。确需更换授权，点击“使用新配对码更换连接”，并使用新码。失败不会主动删除原有效会话；若服务器已更换授权，后续校验的401/403会使旧会话安全失效。

记住这台电脑
• remembered=true表示选择记住；只有服务器确认deviceRemembered=true后，凭据才写入chrome.storage.local。首次来源批准前只保存在storage.session。
• 本地持久记录仅含本机授权令牌、有效期、记住/批准标志及已核对的sourceUserId。没有任务数组、标题、备注、旧tabId、成功时间、Cookie或原站身份请求头，不使用storage.sync。
• session和local都在读写前显式设为TRUSTED_CONTEXTS；令牌不返回content script、popup、DOM或日志。host权限不是源端只读凭证；源站只GET由固定代码保证。
• 记住模式不设自动到期，直到撤销。浏览器重启先显示“正在验证本机授权”，清除上次运行的标签ID与成功时间；每轮都先POST /api/bridge/check {}，通过才读取原站。旧成功记录不冒充本次连通。
• 普通模式有效期由服务器返回，当前24小时；只保留会话，浏览器重启需重新配对。普通新配对成功会清除先前记住的凭据。
• 本机离线时保留已批准的记住凭据，后续重试；401/403清除session/local，不自动复活。其他校验错误也不会读取源站。

工作台标签与登录
• 恢复时查找原站主页的新标签ID。若没有主页，在本机授权校验成功后，最多补开一个active:false的固定主页标签。
• 已选定标签后不会默默换到别的标签。用户主动关闭后，本次浏览器运行不反复重开；后台worker休眠/唤醒也不重置这一限制。下次浏览器启动或明确“重新选择工作台标签”才可再尝试。
• 扩展只在主页“/”及主页查询参数中加载，不在其他路由加载。没有全局tabs权限，创建固定标签使用已有Chrome API能力。
• 原站401/403需要用户正常登录原账号。同账号登录后自动重试，不能复制Cookie、绕过认证或从其他浏览器转移身份。不同userId会停止连接并清除本地连接，不自动混合账号。
• ChatGPT/Codex内置浏览器不支持此Chrome扩展；其中登录不等于Chrome已登录。

忘记与撤销
“忘记这台电脑并断开”先停止读并清理本Chrome凭据，再向固定POST /api/bridge/revoke {}撤销。只有服务器返回200才声明本机撤销成功。
本机离线时删除本地凭据，不保存待重放的撤销令牌，并提示稍后在本机手动撤销。若浏览器存储清理失败会如实提示；仍尽力撤销服务器授权。卸载或清除扩展数据只清浏览器副本，服务器侧授权仍应在本机撤销。

固定网络契约
源站：仅GET https://zzz-to-do.hszzha96.chatgpt.site/api/tasks，credentials:same-origin、cache:no-store、redirect:error，要求JSON、稳定唯一ID和每条同一userId。空列表无法证明账号身份，会保留本机旧数据并报告错误。
本机：仅向http://127.0.0.1:8766的/api/bridge/claim、check、snapshot、status、revoke发送POST；credentials:omit、redirect:error。claim只发送{code}；其他请求使用本机Bearer，绝不发往源站。
claim -> {token,expiresAt,remembered,deviceRemembered}；check {} -> {accepted:true,deviceRemembered,...}；snapshot {sourceUrl,capturedAt,tasks}；status {state}；revoke {}。
没有通用URL/方法代理、页面postMessage桥、cookies/webRequest/scripting权限或任意域名权限。外部消息只来自 127.0.0.1:8771，只有 STATUS 与 SET_COMPLETED 两种。

刷新与验证边界
30秒alarm是尽力调度；可信用户操作、回前台、网络恢复会在约1.2秒和4秒补读。单一队列合并并发请求；epoch及AbortController丢弃过期响应。服务器已经处理的请求不能撤回。
这是快照观测，两次读取之间短暂完成再撤销可能遗漏，不能声称完整事件订阅或保证实时。
在源码包根目录运行node --test tests/test_connector.js。用例使用SIMULATED任务/账号、内存session/local及mock网络/标签，不使用真实授权、生产GET或浏览器安装。真正浏览器加载、系统网络策略和已登录会话恢复仍需人工验收。

核对的Chrome官方文档（2026-11-29）
https://developer.chrome.com/docs/extensions/reference/api/storage — local/session持久性及setAccessLevel。
https://developer.chrome.com/docs/extensions/reference/api/tabs — 创建标签不需tabs权限；host权限可查询相应URL。
https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle — 浏览器onStartup与worker休眠不同；Chrome120支持30秒alarm。
https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts — 静态ISOLATED环境及消息边界。
https://developer.chrome.com/docs/extensions/develop/concepts/network-requests — content同源请求及后台host权限边界。
