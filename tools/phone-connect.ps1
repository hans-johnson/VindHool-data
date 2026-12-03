# 真机直连预览：adb reverse + 手机浏览器打开本地预览服务
# 前置：手机 USB 连接、已授权 USB 调试；终端 1 已跑 `node tools/dev-preview.js --no-chrome`

$ErrorActionPreference = 'Stop'

# 找 adb：优先本机 aerial-setup 里的，其次 PATH
$adbCandidates = @(
  'C:\Users\PHANT\aerial-setup\platform-tools\adb.exe',
  "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
)
$adb = $adbCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $adb) {
  $cmd = Get-Command adb -ErrorAction SilentlyContinue
  if ($cmd) { $adb = $cmd.Source } else { Write-Host '找不到 adb.exe' -ForegroundColor Red; exit 1 }
}

$port = 8010
$page = '/index.html'

Write-Host "adb: $adb"
& $adb start-server | Out-Null
$devices = (& $adb devices) | Where-Object { $_ -match '\tdevice$' }
if (-not $devices) {
  Write-Host '没有可用的设备。请插上手机、在手机上确认「允许 USB 调试」后重试。' -ForegroundColor Yellow
  Write-Host '当前 adb devices 输出:'
  & $adb devices
  exit 1
}

& $adb reverse "tcp:$port" "tcp:$port"
if ($LASTEXITCODE -ne 0) { Write-Host 'adb reverse 失败' -ForegroundColor Red; exit 1 }

$url = "http://localhost:$port$page"
& $adb shell am start -a android.intent.action.VIEW -d $url | Out-Null

Write-Host ""
Write-Host "已建立端口映射，手机上应该已经打开: $url" -ForegroundColor Green
Write-Host "改完 index.html 保存，手机页面会自动刷新；手机浏览器按返回键即可退出。"
Write-Host "断开映射: $adb reverse --remove tcp:$port"
