# Douyin Bot Framework

用 Node.js 22+ 和 Playwright 控制 Chrome 或 Edge。在抖音网页版悬停「通知」，监听新出现的评论 @，打开对应视频并定位原评论。

## 在 Windows 上启动

把完整项目复制或解压到当前用户可写的文件夹。两条启动命令会优先使用本机的 Node.js 22 或更高版本。缺少 Node.js 时，脚本会从 Node.js 官网下载免安装版到项目内的 `.runtime/`，并通过 npm 安装缺失的依赖。首次下载需要联网，无需管理员权限。

电脑需要装有 Chrome 或 Edge。如果只有 Edge，在网页设置里选择 Edge，或在命令行加上 `--browser msedge`。跨电脑复制时可省略 `node_modules/`、`.runtime/` 和 `.bot-state/`，换电脑后在 Bot 打开的浏览器里重新登录。

## 本地管理后台

```powershell
.\start-dashboard.cmd
```

打开 [本地管理后台](http://127.0.0.1:4173)。可以在页面启动和停止 Bot、查看实时日志，以及设置浏览器、窗口模式、悬停间隔、监听对象和回复内容。端口已占用时，可以用 `.\start-dashboard.cmd --port 4174`。

后台首次使用默认开启「显示窗口」和「仅预览」。启动后，在打开的浏览器中登录抖音，等页面显示「正在监听」再发新的 @。已有的命令行 Bot 会占用同一个浏览器配置，切到后台前先退出命令行 Bot。

网页设置保存在 `.bot-state/dashboard-settings.json`。Bot 运行中也可以保存设置，重启 Bot 后生效。关闭网页标签后，后台和已启动的 Bot 会继续运行。按终端里的 `Ctrl+C` 会一起关闭。

### 使用 AI 生成回复

1. 在「运行设置」里把「回复来源」切到「AI 生成」。
2. 填写支持 OpenAI Chat Completions 格式的 Base URL 和模型 ID。按服务商要求填写 API Key。OpenAI 的 Base URL 是 `https://api.openai.com/v1`。其他服务商使用它提供的地址和模型 ID。`localhost`、`127.0.0.1` 和 `[::1]` 上的本机服务可以用 HTTP。
3. 点「测试连接」查看用示例评论生成的结果，再保存并启动 Bot。可先用「仅预览」看实际 @ 生成的回复，确认后切换到「自动发送」。

Bot 将去掉自身提及后的评论正文发送给已配置的 AI 服务。空正文和接口错误会在日志中标明并跳过。API Key 明文保存在本机的 `.bot-state/dashboard-settings.json`，只用于与保存时一致的接口地址。可以在网页清除已保存的 Key。测试连接使用表单中的设置和示例评论，不会保存设置或发抖音评论。

## 试跑

```powershell
.\start-bot.cmd --browser chrome
```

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
