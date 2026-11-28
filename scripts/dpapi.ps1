param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('protect', 'unprotect')]
    [string]$Mode
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$raw = [Console]::In.ReadToEnd()
$b64 = $raw.Trim()
if ([string]::IsNullOrEmpty($b64)) { throw 'no input' }

$bytes = [Convert]::FromBase64String($b64)

if ($Mode -eq 'protect') {
    $out = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
}
else {
    $out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')
}

[Console]::Out.Write([Convert]::ToBase64String($out))
