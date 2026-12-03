# 开发预览（手机尺寸）

不修改 `index.html`，只提供本地预览回路。

## A. Chrome 手机模拟 + 自动刷新（默认）

```powershell
node tools/dev-preview.js
```

- 服务跑在 `http://127.0.0.1:8010/index.html`（避开你已占用的 8000）。
- 会启动一个独立 profile 的 Chrome，用 CDP 强制成 390×844、DPR 3、`mobile=true`、开启触摸。
- 保存 `index.html` → 页面自动刷新；每次刷新会往 `%TEMP%\delijn-devpreview\shots\` 存一张自检截图。
- 换机型：`--width 360 --height 800 --dpr 2`；只起服务不拉浏览器：`--no-chrome`；不截图：`--no-shot`。

## B. 真机直连（最真实）

```powershell
node tools/dev-preview.js --no-chrome     # 终端 1
powershell -File tools/phone-connect.ps1  # 终端 2（USB 插好手机、开 USB 调试）
```

- 脚本做 `adb reverse tcp:8010 tcp:8010`，并用 `am start` 在手机上打开 `http://localhost:8010/index.html`。
- 手机上也是同一个服务：改完文件手机上的页面同样自动刷新。
- 断开：`adb reverse --remove tcp:8010`；手机浏览器后退即可。

## 停掉预览

- 终端里 Ctrl+C（会一并关掉它启动的 Chrome）。
- 端口被占时换端口：`node tools/dev-preview.js --port 8011`。

## C. Android 模拟器

本机**没有** SDK / emulator / AVD，且 C 盘只剩约 11.8 GB，暂不建议安装（详见对话里的体检结论）。
