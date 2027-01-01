#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$JavaHome = $env:JAVA_HOME
)

$ErrorActionPreference = 'Stop'
$androidDir = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent $androidDir
$buildDir = Join-Path $androidDir 'build\jvm-tests'

$javac = if ($JavaHome) { Join-Path $JavaHome 'bin\javac.exe' } else { 'javac' }
$java = if ($JavaHome) { Join-Path $JavaHome 'bin\java.exe' } else { 'java' }

if (-not (Get-Command $javac -ErrorAction SilentlyContinue) -and -not (Test-Path -LiteralPath $javac)) {
    throw "javac not found. Install JDK 17+ or set JAVA_HOME."
}

if (Test-Path -LiteralPath $buildDir) {
    Remove-Item -LiteralPath $buildDir -Recurse -Force
}
New-Item -ItemType Directory -Path $buildDir -Force | Out-Null

$sources = @(
    (Join-Path $androidDir 'app\src\main\java\com\tailremote\viewer\ViewerConfig.java'),
    (Join-Path $androidDir 'app\src\main\java\com\tailremote\viewer\ConnectWatchPolicy.java'),
    (Join-Path $androidDir 'app\src\main\java\com\tailremote\viewer\TransferUtils.java'),
    (Join-Path $androidDir 'app\src\main\java\com\tailremote\viewer\AssetSource.java'),
    (Join-Path $androidDir 'app\src\main\java\com\tailremote\viewer\ProxyServer.java'),
    (Join-Path $androidDir 'tests\java\ViewerConfigTest.java'),
    (Join-Path $androidDir 'tests\java\ConnectWatchPolicyTest.java'),
    (Join-Path $androidDir 'tests\java\TransferUtilsTest.java'),
    (Join-Path $androidDir 'tests\java\ProxyServerTest.java')
)

& $javac -encoding UTF-8 --add-modules jdk.httpserver -d $buildDir @sources
if ($LASTEXITCODE -ne 0) {
    throw "javac failed with exit code $LASTEXITCODE"
}

foreach ($testClass in @('ViewerConfigTest', 'ConnectWatchPolicyTest', 'TransferUtilsTest', 'ProxyServerTest')) {
    & $java --add-modules jdk.httpserver -cp $buildDir $testClass
    if ($LASTEXITCODE -ne 0) {
        throw "$testClass failed with exit code $LASTEXITCODE"
    }
}
