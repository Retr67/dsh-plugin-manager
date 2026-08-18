<#
.SYNOPSIS
  One-command installer for dsh-plugin-manager into a DeepSeek Harness profile.

.DESCRIPTION
  Wraps the official `dsh plugin --profile <name> add <source>` command:
    * default <source>  = this repository's own absolute path (local install)
    * you can override  = -Spec "github:<owner>/<repo>" after publishing, or any
                           npm/git/path spec pnpm understands
    * default profile   = web (override with -Profile)

  The official command adds the dependency AND, because this package declares
  `dsh.bundle`, auto-registers it into `dsh.profile.bundles`. After it
  finishes, restart dsh and open Settings -> Plugins -> Plugin Manager.

.EXAMPLE
  .\install.ps1
  .\install.ps1 -Profile myprofile
  .\install.ps1 -Spec "github:<owner>/<repo>"   # after publishing to GitHub
#>
[CmdletBinding()]
param(
  [string]$Profile = "web",
  [string]$Spec = ""
)

$ErrorActionPreference = "Stop"

if (-not $Spec) {
  # Default to this repository's own path so running ./install.ps1 works locally.
  $RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
  $Spec = "file:$RepoRoot"
  Write-Host "Using local source: $Spec" -ForegroundColor Cyan
}

Write-Host "Installing dsh-plugin-manager into profile '$Profile' from: $Spec" -ForegroundColor Cyan

& dsh plugin --profile $Profile add $Spec

if ($LASTEXITCODE -ne 0) {
  Write-Error "dsh plugin add failed with exit code $LASTEXITCODE"
  exit $LASTEXITCODE
}

Write-Host ""
Write-Host "✔ dsh-plugin-manager installed into profile '$Profile'." -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. Restart dsh."
Write-Host "  2. Open  Settings -> Plugins -> Plugin Manager  to manage plugins."
