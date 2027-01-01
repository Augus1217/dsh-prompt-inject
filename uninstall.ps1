# Removes the package and the insert block the installer added. Other rows are untouched.
#
#   powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
#   powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -DshHome D:\dsh -Profile web
param(
  [string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }),
  [string]$Profile = $(if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { '' })
)
$ErrorActionPreference = 'Stop'

$profilesDir = Join-Path $DshHome 'profiles'
if (-not $Profile) {
  $hasWeb = Test-Path (Join-Path $profilesDir 'web')
  $hasDesktop = Test-Path (Join-Path $profilesDir 'desktop')
  if ($hasWeb -and $hasDesktop) {
    throw "web 与 desktop 两个 profile 都在，挑一个：桌面版用 -Profile desktop，dsh web 用 -Profile web"
  } elseif ($hasWeb) { $Profile = 'web' }
  elseif ($hasDesktop) { $Profile = 'desktop' }
  else {
    $seen = @(Get-ChildItem -Name $profilesDir -ErrorAction SilentlyContinue) -join ' '
    throw "找不到可卸载的 profile：$profilesDir 下有 $seen，用 -Profile 指定"
  }
  Write-Host "自动选中 profile：$Profile"
}

$profileDir = Join-Path $profilesDir $Profile
$target = Join-Path (Join-Path $profileDir 'node_modules') 'dsh-prompt-inject'
$patch = Join-Path $profileDir 'cordis.patch.yml'

if (Test-Path $target) { Remove-Item $target -Recurse -Force; Write-Host "已删除 $target" }
else { Write-Host "未找到 $target（可能已经卸载过）" }

if ((Test-Path $patch) -and (Select-String -Path $patch -Pattern '# dsh-prompt-inject \(installed by install\.(sh|ps1)\)' -Quiet)) {
  $backup = "$patch.bak-prompt-inject-uninstall-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
  Copy-Item $patch $backup
  $lines = @(Get-Content -Path $patch)
  $mark = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '# dsh-prompt-inject \(installed by install\.(sh|ps1)\)') { $mark = $i; break }
  }
  if ($mark -ge 0) {
    # 挂载块 = 注释行 + 后面 3 行（- insert: / - id: / name:）；它前面的空行是安装时加的分隔，一并收走。
    $remove = 4
    if ($mark -gt 0 -and $lines[$mark - 1].Trim() -eq '') { $mark -= 1; $remove = 5 }
    $drop = [Math]::Min($remove, $lines.Count - $mark)
    $kept = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $lines.Count; $i++) {
      if ($i -lt $mark -or $i -ge ($mark + $drop)) { $kept.Add($lines[$i]) }
    }
    [System.IO.File]::WriteAllLines($patch, $kept, (New-Object System.Text.UTF8Encoding($false)))
  }
  Write-Host "已移除挂载行（备份：$backup）"
} else {
  Write-Host "未找到由本安装脚本写入的挂载行；如是手工添加的，请自行删除"
}
Write-Host "配置数据 $DshHome\prompt-inject\config.json 已保留。重启 dsh web 后生效。"
