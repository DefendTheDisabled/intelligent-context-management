@echo off
setlocal DisableDelayedExpansion
if not defined ICM_RUNTIME (
    echo icm-cmd: run this inside an OpenCode session with the ICM plugin loaded >&2
    exit /b 127
)
if not defined ICM_CLI (
    echo icm-cmd: run this inside an OpenCode session with the ICM plugin loaded >&2
    exit /b 127
)
set "BUN_BE_BUN=1"
for %%I in ("%ICM_CLI%") do set "ICM_PACKET_DIR=%%~dpI"
"%ICM_RUNTIME%" --no-env-file --no-install "--config=%ICM_PACKET_DIR%bunfig.toml" "%ICM_CLI%" %*
exit /b %errorlevel%
