# agenthub: installer for Windows.  irm https://raw.githubusercontent.com/hhhsimo/agenthub/main/install.ps1 | iex
# Downloads the project into ~\agenthub-app (AGENTHUB_DIR to change), then runs the guided setup.
# ASCII only: Windows PowerShell 5.1 misreads other characters.
& {
  $ErrorActionPreference = 'Stop'
  $repo = 'https://github.com/hhhsimo/agenthub.git'
  $dir = if ($env:AGENTHUB_DIR) { $env:AGENTHUB_DIR } else { Join-Path $HOME 'agenthub-app' }

  function Update-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + $env:Path }
  function Install-Tool($id, $url) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw "Please install $id first: $url" }
    Write-Host "Installing $id..."
    winget install --id $id -e --accept-source-agreements --accept-package-agreements
    Update-Path
  }
  function Get-NodeMajor { if (Get-Command node -ErrorAction SilentlyContinue) { [int]((node -v).TrimStart('v').Split('.')[0]) } else { 0 } }

  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Install-Tool 'Git.Git' 'https://git-scm.com' }
  if ((Get-NodeMajor) -lt 22) { Install-Tool 'OpenJS.NodeJS.LTS' 'https://nodejs.org' }
  if ((Get-NodeMajor) -lt 22) { throw 'Node.js 22 or later is required: https://nodejs.org (then open a new terminal and try again)' }

  if (Test-Path (Join-Path $dir '.git')) { git -C $dir pull --ff-only } else { git clone --depth 50 $repo $dir }
  if ($LASTEXITCODE -ne 0) { throw 'git failed' }
  Set-Location $dir
  node scripts/setup.mjs
}
