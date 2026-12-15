$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:TASKRAIL_RUNNER -ne 'github-hosted' -or -not $IsWindows) {
  throw '仅在 GitHub 托管的临时 Windows 运行器上安装验收。'
}

$setup = @(Get-ChildItem -LiteralPath "$PSScriptRoot\..\src-tauri\target\release\bundle\nsis" -Filter '*-setup.exe')
if ($setup.Count -ne 1) { throw '需要唯一的 NSIS 安装程序。' }
$root = Join-Path $env:RUNNER_TEMP 'Taskrail-CLI'
$bin = Join-Path $root 'bin'
$before = [Environment]::GetEnvironmentVariable('Path', 'User')

function Invoke-Installer([string]$File, [string]$Arguments) {
  $proc = Start-Process -FilePath $File -ArgumentList $Arguments -WindowStyle Hidden -PassThru
  if (-not $proc.WaitForExit(120000) -or $proc.ExitCode -ne 0) { throw "安装或卸载失败 $File" }
}

function Test-Tools {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (@($userPath.Split(';') | Where-Object { $_ -eq $bin }).Count -ne 1) {
    throw '用户 PATH 中应恰有一条本次安装的 bin 路径。'
  }
  $version = (& "$root\taskrail.exe" --version | Out-String).Trim()
  if ($version -notmatch '^taskrail (.+ \([a-f0-9]+\+[a-f0-9]{12}\))$') { throw "桌面构建标识异常 $version" }
  $build = $Matches[1]
  foreach ($name in 'taskrail-agent', 'taskrail-server') {
    $exe = Join-Path $bin "$name.exe"
    if ((& $exe --version) -ne "$name $build") { throw "$name 构建标识不一致。" }
    if ((Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash -LiteralPath "$root\$name.exe").Hash) {
      throw "$name 安装副本与原件不同。"
    }
  }
  if ((& "$bin\taskrail-agent.exe" --help | Out-String) -notmatch '\bnotify\b') { throw '缺少主动通知命令。' }
}

Invoke-Installer $setup[0].FullName "/S /NS /D=$root"
Test-Tools
Remove-Item -LiteralPath "$bin\taskrail-server.exe"
Invoke-Installer $setup[0].FullName "/S /NS /UPDATE /D=$root"
Test-Tools
Invoke-Installer "$root\uninstall.exe" "/S _?=$root"
if ([Environment]::GetEnvironmentVariable('Path', 'User') -cne $before) { throw '卸载未恢复原用户 PATH。' }
foreach ($name in 'taskrail-agent.exe', 'taskrail-server.exe') {
  if (Test-Path -LiteralPath "$bin\$name") { throw "卸载残留 $name" }
}
