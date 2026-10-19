@echo off
setlocal
if not defined ICM_RUNTIME (
    echo icm-cmd: run this inside an OpenCode session with the ICM plugin loaded >&2
    exit /b 127
)
if not defined ICM_CLI (
    echo icm-cmd: run this inside an OpenCode session with the ICM plugin loaded >&2
    exit /b 127
)
set "BUN_BE_BUN=1"
"%ICM_RUNTIME%" "%ICM_CLI%" %*
exit /b %errorlevel%
