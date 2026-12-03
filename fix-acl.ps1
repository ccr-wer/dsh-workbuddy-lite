# 修 dsh profile 里被设成「只读」的 package.json
#
# 症状：dsh 插件页点安装报「没有写入权限」，或者 pnpm 报
#       EPERM / copyfile ... Access is denied。
# 原因：dsh 往 profile 的 node_modules 里铺依赖时，有几个包的 package.json
#       只给了 Read 权限。pnpm 要重写这几个文件时就卡住了。
# 修法：文件属主本来就是我们自己，属主能改自己的 DACL，所以**不用管理员**。
#       只有属主不是当前用户时才需要提权 —— 脚本会自己判断并提示。
#
# 用法：双击 修复插件权限.cmd（推荐），或
#       powershell -ExecutionPolicy Bypass -File D:\dsh-workbuddy\fix-acl.ps1

$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
$isAdmin = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)

Write-Host "当前用户：$($identity.Name)$(if ($isAdmin) { '（已提权）' })"

# 只扫 dsh 真正在用的那个 home。桌面版用的是 ~/.dsh；设了 DSH_HOME 就听它的。
# D:\DSH 这类安装目录里也有一份老 profile，扫它只会刷一屏无关告警。
$dshHomes = @()
if ($env:DSH_HOME) { $dshHomes += $env:DSH_HOME }
$dshHomes += (Join-Path $env:USERPROFILE '.dsh')
$dshHomes = $dshHomes | Select-Object -Unique | Where-Object { Test-Path -LiteralPath $_ }

$profileDirs = @()
foreach ($dshHome in $dshHomes) {
  foreach ($dir in Get-ChildItem -LiteralPath (Join-Path $dshHome 'profiles') -Directory -ErrorAction SilentlyContinue) {
    if ($dir.Name -eq 'node_modules') { continue }
    if (Test-Path -LiteralPath (Join-Path $dir.FullName 'node_modules')) { $profileDirs += $dir.FullName }
  }
}

if ($profileDirs.Count -eq 0) {
  Write-Host '没找到任何 dsh profile —— 先启动一次 dsh 再来。' -ForegroundColor Yellow
  Read-Host '按回车退出'
  exit 1
}

Write-Host "要检查的 profile：$($profileDirs.Count) 个"
Write-Host ''

$fixed = 0
$blocked = @()

foreach ($profileDir in $profileDirs) {
  $root = Join-Path $profileDir 'node_modules'

  # 只碰 pnpm 会重写的那些 package.json：<包> 与 @scope/<包>，不往深处递归。
  $candidates = @()
  foreach ($entry in Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue) {
    if ($entry.Name -eq '.bin' -or $entry.Name -eq '.pnpm') { continue }
    if ($entry.Name -like '@*') {
      foreach ($inner in Get-ChildItem -LiteralPath $entry.FullName -Directory -ErrorAction SilentlyContinue) {
        $file = Join-Path $inner.FullName 'package.json'
        if (Test-Path -LiteralPath $file) { $candidates += $file }
      }
      continue
    }
    $file = Join-Path $entry.FullName 'package.json'
    if (Test-Path -LiteralPath $file) { $candidates += $file }
  }

  foreach ($file in $candidates) {
    # 用「能不能拿到写句柄」判断真实权限，比读 DACL 准：不写内容，只开一次。
    try {
      $handle = [System.IO.File]::Open($file, 'Open', 'Write', 'None')
      $handle.Close()
      continue
    } catch {
      # 落下来就是要修的
    }

    $owner = $null
    try { $owner = (Get-Acl -LiteralPath $file).Owner } catch { }
    $ownerIsMe = $owner -and ($owner -eq $identity.Name -or $owner -like "*\$($identity.Name)")

    if (-not $ownerIsMe -and -not $isAdmin) {
      $blocked += $file
      continue
    }

    try {
      $acl = Get-Acl -LiteralPath $file
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $identity.Name,
        [System.Security.AccessControl.FileSystemRights]::Modify,
        [System.Security.AccessControl.AccessControlType]::Allow
      )
      $acl.AddAccessRule($rule)
      Set-Acl -LiteralPath $file -AclObject $acl
      Write-Host "  ✓ 已修：$file" -ForegroundColor Green
      $fixed++
    } catch {
      $blocked += $file
    }
  }
}

Write-Host ''
if ($blocked.Count -gt 0) {
  Write-Host "$($blocked.Count) 个文件属主不是当前用户，必须提权才能改：" -ForegroundColor Yellow
  $blocked | ForEach-Object { Write-Host "  - $_" -ForegroundColor DarkGray }
  Write-Host ''
  Write-Host '右键 修复插件权限.cmd → 以管理员身份运行，再跑一次就好。' -ForegroundColor Yellow
} elseif ($fixed -gt 0) {
  Write-Host "修好 $fixed 个文件。现在回 dsh 的插件页重新安装即可。" -ForegroundColor Green
} else {
  Write-Host '权限没问题，装不上就是别的原因（把 dsh 的报错原文发我）。' -ForegroundColor Green
}
Read-Host '按回车关闭'
