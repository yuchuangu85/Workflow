@echo off
setlocal enabledelayedexpansion

REM ============================================================
REM  log_filter.bat
REM  Drag a logcat file onto this bat, then choose a mode:
REM    [1] keyword + before/after seconds (time window)
REM    [2] target line number + before/after lines
REM ============================================================

set "SCRIPT_DIR=%~dp0"
set "PY_SCRIPT=%SCRIPT_DIR%log_filter.py"

REM 1) get dragged file
set "LOGFILE=%~1"
if "%LOGFILE%"=="" (
    set /p "LOGFILE=Input or drag log file path: "
)
set "LOGFILE=%LOGFILE:"=%"

if not exist "%LOGFILE%" (
    echo [!] File not found: %LOGFILE%
    goto :end
)

echo.
echo Selected file: %LOGFILE%
echo.

REM 2) choose mode
echo Choose extract mode:
echo    [1] keyword + before/after seconds (time window)
echo    [2] target line number + before/after lines
set /p "MODE=Mode (1 or 2, default 1): "
if "%MODE%"=="" set "MODE=1"

if "%MODE%"=="2" goto :line_mode

:keyword_mode
REM keyword
set /p "KEYWORD=Search keyword: "
if "%KEYWORD%"=="" (
    echo [!] Keyword cannot be empty
    goto :end
)

set /p "BEFORE=Before seconds (e.g. 10 or 10s): "
if "%BEFORE%"=="" set "BEFORE=15"

set /p "AFTER=After seconds (e.g. 1 or 1s): "
if "%AFTER%"=="" set "AFTER=1"

echo.
echo ============================================================
echo   File    : %LOGFILE%
echo   Keyword : %KEYWORD%
echo   Before  : %BEFORE% s
echo   After   : %AFTER% s
echo ============================================================
echo.

python "%PY_SCRIPT%" "%LOGFILE%" "%KEYWORD%" "%BEFORE%" "%AFTER%"
goto :end

:line_mode
set /p "LINENO=Target line number: "
if "%LINENO%"=="" (
    echo [!] Line number cannot be empty
    goto :end
)

set /p "BEFORE=Before lines (e.g. 50): "
if "%BEFORE%"=="" set "BEFORE=50"

set /p "AFTER=After lines (e.g. 50): "
if "%AFTER%"=="" set "AFTER=50"

echo.
echo ============================================================
echo   File    : %LOGFILE%
echo   Line    : %LINENO%
echo   Before  : %BEFORE% lines
echo   After   : %AFTER% lines
echo ============================================================
echo.

python "%PY_SCRIPT%" --line "%LOGFILE%" "%LINENO%" "%BEFORE%" "%AFTER%"
goto :end

:end
echo.
pause
endlocal
