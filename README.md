# Douyin Bot Framework

用 Node.js 22+ 和 Playwright 控制 Chrome 或 Edge。在抖音网页版悬停「通知」，监听新出现的评论 @，打开对应视频并定位原评论。

## 试跑

```powershell
.\start-bot.cmd --browser chrome
```

Windows 的启动脚本会优先使用 `PATH` 中的 Node.js 22+，也能使用 Codex 自带的 Node.js。本机工作区已安装依赖。若把项目复制到另一台电脑，先用 `npm install` 安装依赖。

用 Edge 时，把 `chrome` 改为 `msedge`。程序会打开专用浏览器窗口，首次需要在窗口里登录 Bot 账号。等终端显示「开始监听新 @ 通知」后，再用测试账号在一个视频下 @Bot。

空闲监听时，程序默认每 15 秒移开鼠标并重新悬停「通知」，每 60 秒刷新网页。正在定位评论或回复时，刷新会等当前操作结束。用 `--hover-interval 10` 可以把重新悬停间隔改为 10 秒。

默认显示定位结果和拟回复文本。确认预览指向原评论后，用下面的命令开启发送，再发一条新的 @ 测试评论。`--only-from` 按通知里显示的完整昵称筛选。

```powershell
.\start-bot.cmd --browser chrome --only-from "你的测试账号昵称" --reply "收到，这是一条测试回复。" --send
```

程序启动时把当前通知作为基线。定位时优先使用评论 ID，其次在已加载的评论中匹配作者和完整正文。发送前检查回复框显示的收件人，并在 `.bot-state/` 中记录提交尝试，用于重启后去重。终端显示「已点击发送，暂未在原评论下读回回复」时，可在浏览器确认结果。

## 无窗口运行

默认显示窗口，方便登录和查看调试过程。`--headless` 无浏览器窗口，运行日志仍显示在 PowerShell 中。

```powershell
.\start-bot.cmd --browser chrome --headless --send
```

首次先用可见窗口登录，再按 `Ctrl+C` 退出，然后用同一个 `--browser` 切换模式。每种浏览器各自保存登录状态。登录过期时，用可见窗口重新登录。

定位到评论后，日志显示原始评论和去掉 Bot 提及后的正文。监听与回复日志也会写入 `.bot-state/<浏览器>/activity.log`。程序能识别唯一的提及时会自动去掉它。评论里有多个提及时，用 `--bot-id "Bot昵称"` 指定抖音评论里 `@` 后显示的名称，其他人的提及会保留。发送用 `--reply` 设置的文本，也可以使用默认的测试回复。

## 本地验证

```powershell
node --test
```

测试用本地模拟页面覆盖悬停、DOM 更新、视频跳转及评论回复。页面选择器集中在 `douyin.mjs`。
