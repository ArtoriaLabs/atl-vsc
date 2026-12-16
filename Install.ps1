
# Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
# SPDX-License-Identifier: MIT

$ErrorActionPreference = 'Stop'
$vsixPath = Join-Path $PSScriptRoot '.local-build/atl-vsc.vsix'

& npm --prefix $PSScriptRoot run package
if ($LASTEXITCODE) {
    exit $LASTEXITCODE
}

if (!(Test-Path -LiteralPath $vsixPath -PathType Leaf)) {
    throw "Package did not create $vsixPath"
}

& code --install-extension $vsixPath --force
exit $LASTEXITCODE

