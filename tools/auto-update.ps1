# VindHool 本地自动更新（计划任务入口）
# 按周期检查并执行：线路 30 天 / 车队补录 7 天 / 照片摄点 90 天，然后构建 + 体检；
# 体检通过且给了 -VmHost 时，自动上传并切换线上页面。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\auto-update.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\auto-update.ps1 -VmHost 1.2.3.4 -SshUser root
#   ... -NoDeploy   只本地更新，不上传
#   ... -Force      忽略周期，本次全部执行

param(
  [string]$VmHost = '',
  [string]$SshUser = 'root',
  [switch]$NoDeploy,
  [switch]$Force,
  [switch]$DryRun,
  [int]$RoutesDays = 30,
  [int]$FleetDays = 7,
  [int]$PhotosDays = 90
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$LogDir = Join-Path $Root 'data\logs'
$StatePath = Join-Path $Root 'data\.auto-update-state.json'
$LockPath = Join-Path $Root 'data\.auto-update.lock'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log = Join-Path $LogDir ("auto-update-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))

function Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Write-Host $line
  Add-Content -Path $Log -Value $line -Encoding utf8
}

# 防止计划任务重叠执行
if (Test-Path $LockPath) {
  $age = (Get-Date) - (Get-Item $LockPath).LastWriteTime
  if ($age.TotalHours -lt 6) {
    Log "已有任务在跑（锁文件 $LockPath，$([int]$age.TotalMinutes) 分钟前），本次退出"
    exit 0
  }
  Log "锁文件超过 6 小时，视为残留，继续执行"
}
Set-Content -Path $LockPath -Value $PID -Encoding utf8

function Remove-Lock {
  if (Test-Path $LockPath) { Remove-Item $LockPath -Force -ErrorAction SilentlyContinue }
}

function Get-State {
  if (Test-Path $StatePath) {
    try { return Get-Content $StatePath -Raw | ConvertFrom-Json } catch { }
  }
  return [pscustomobject]@{}
}

function Test-Due($state, [string]$key, [int]$days) {
  if ($Force) { return $true }
  $last = $state.$key
  if (-not $last) { return $true }
  try {
    return ((Get-Date) - [datetime]$last).TotalDays -ge $days
  } catch { return $true }
}

function Invoke-Step([string]$label, [string[]]$nodeArgs) {
  Log "开始：$label（node tools/update.mjs $($nodeArgs -join ' ')）"
  & node (Join-Path $Root 'tools\update.mjs') @nodeArgs 2>&1 | Tee-Object -FilePath $Log -Append
  $code = $LASTEXITCODE
  if ($code -eq 0) { Log "完成：$label" } else { Log "失败：$label（退出码 $code）" }
  return ($code -eq 0)
}

$state = Get-State
$requiredFailed = $false
$updated = @()
$photosRan = $false

try {
  Log "===== VindHool 自动更新开始（VmHost='$VmHost'，NoDeploy=$NoDeploy，Force=$Force）====="

  $plan = @()
  if (Test-Due $state 'routes' $RoutesDays) { $plan += '线路' }
  if (Test-Due $state 'fleet' $FleetDays) { $plan += '车队补录' }
  if (Test-Due $state 'photos' $PhotosDays) { $plan += '照片摄点' }
  $plan += '构建 + 体检'
  Log ("本次计划：" + ($plan -join ' → '))
  if ($DryRun) { Log '干跑模式，不执行'; exit 0 }

  if (Test-Due $state 'routes' $RoutesDays) {
    if (Invoke-Step '更新线路与站点' @('routes')) {
      $state | Add-Member -NotePropertyName routes -NotePropertyValue (Get-Date -Format 'yyyy-MM-dd') -Force
      $updated += 'routes'
    } else { $requiredFailed = $true }
  } else { Log "跳过：线路（上次 $($state.routes)）" }

  if (Test-Due $state 'fleet' $FleetDays) {
    if (Invoke-Step '车队增量补录' @('fleet:add')) {
      $state | Add-Member -NotePropertyName fleet -NotePropertyValue (Get-Date -Format 'yyyy-MM-dd') -Force
      $updated += 'fleet'
    } else { $requiredFailed = $true }
  } else { Log "跳过：车队（上次 $($state.fleet)）" }

  if (Test-Due $state 'photos' $PhotosDays) {
    # 三站独立，失败只记警告，不阻塞构建；部分成功也会合并到本地库
    $photosRan = $true
    $photoOk = $true
    foreach ($site in @('transphoto', 'busphoto', 'fotobus')) {
      if (-not (Invoke-Step "照片摄点 $site" @("photos:$site"))) { $photoOk = $false }
    }
    if ($photoOk) {
      $state | Add-Member -NotePropertyName photos -NotePropertyValue (Get-Date -Format 'yyyy-MM-dd') -Force
      $updated += 'photos'
    } else { Log "警告：照片摄点部分站点失败，下个周期重试" }
  } else { Log "跳过：照片摄点（上次 $($state.photos)）" }

  if ($updated.Count -eq 0 -and -not $photosRan) {
    Log "本次没有到期任务，跳过构建与上传"
    exit 0
  }

  # 构建 + 体检（体检 ERROR>0 时 build 退出码非 0）
  if (-not (Invoke-Step '构建 + 体检' @('build'))) {
    Log "构建或体检失败，禁止上传。日志：$Log"
    exit 2
  }

  if ($requiredFailed) {
    Log "有必需步骤失败（线路/车队），本次不上传"
    exit 1
  }

  if ([string]::IsNullOrWhiteSpace($VmHost) -or $NoDeploy) {
    Log "未提供 -VmHost 或指定了 -NoDeploy，跳过上传。本地 index.html 已更新"
    exit 0
  }

  Log "上传到 VM：$SshUser@$VmHost"
  & (Join-Path $Root 'deploy\sync.ps1') -VmHost $VmHost -User $SshUser
  if ($LASTEXITCODE -ne 0) { Log "上传失败（退出码 $LASTEXITCODE）"; exit 3 }

  & ssh -o BatchMode=yes "$SshUser@$VmHost" "bash /opt/vinhool/update.sh"
  if ($LASTEXITCODE -ne 0) { Log "远端切换失败（退出码 $LASTEXITCODE）"; exit 3 }

  Log "上线完成：https://$VmHost/（若有域名以域名为准）"
  exit 0
}
finally {
  try {
    $state | ConvertTo-Json -Depth 5 | Set-Content -Path $StatePath -Encoding utf8
  } catch { Log "写状态文件失败：$_" }
  Remove-Lock
}
