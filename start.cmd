@echo off
setlocal
for %%P in (python py) do (
    %%P -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
    if not errorlevel 1 (
        set "launcher=%%P"
        goto launch
    )
)
echo Python 3.10 or newer is required. 1>&2
pause
exit /b 1

:launch
%launcher% "%~dp0server.py" --open-browser %*
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
