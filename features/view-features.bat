@echo off
setlocal
chcp 65001 >nul

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

set "PROJECT_DIR="
set "EXPLICIT_PROJECT="
if not "%~1"=="" if exist "%~1\" set "EXPLICIT_PROJECT=1"
if defined EXPLICIT_PROJECT goto :locate_view

call :resolve_project "%SCRIPT_DIR%"
if not defined PROJECT_DIR goto :no_features

:locate_view
set "VIEW_SCRIPT="
call :find_view_script "%FUDD_VIEW_SCRIPT%"
if not defined VIEW_SCRIPT if defined AGENTS_HOME call :find_view_script "%AGENTS_HOME%\skills\feature-unit-development\scripts\view.py"
if not defined VIEW_SCRIPT call :find_view_script "%USERPROFILE%\.agents\skills\feature-unit-development\scripts\view.py"
if not defined VIEW_SCRIPT call :find_view_script "%USERPROFILE%\.codex\skills\feature-unit-development\scripts\view.py"
if not defined VIEW_SCRIPT call :find_view_script "%USERPROFILE%\.claude\skills\feature-unit-development\scripts\view.py"
if not defined VIEW_SCRIPT call :find_view_script "%USERPROFILE%\.gemini\skills\feature-unit-development\scripts\view.py"
if not defined VIEW_SCRIPT call :find_view_script "%USERPROFILE%\.gemini\antigravity\skills\feature-unit-development\scripts\view.py"
if not defined VIEW_SCRIPT call :find_view_script "%SCRIPT_DIR%\..\scripts\view.py"
if not defined VIEW_SCRIPT goto :no_view_script

set "PY_CMD="
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=py -3"
if defined PY_CMD goto :run_view

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=python"
if defined PY_CMD goto :run_view

where conda >nul 2>&1
if errorlevel 1 goto :no_python
conda run --no-capture-output -n base python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
if not errorlevel 1 set "PY_CMD=conda run --no-capture-output -n base python"
if not defined PY_CMD goto :no_python

:run_view
if defined EXPLICIT_PROJECT goto :run_explicit

for %%I in ("%PROJECT_DIR%") do set "PROJECT_NAME=%%~nxI"
title 功能视图 - %PROJECT_NAME%
echo 项目目录：%PROJECT_DIR%
echo 正在启动功能视图（按 Ctrl+C 或关闭窗口停止）...
%PY_CMD% "%VIEW_SCRIPT%" "%PROJECT_DIR%" %*
if errorlevel 1 goto :run_failed
exit /b 0

:run_explicit
set "TARGET_DIR=%~1"
if "%TARGET_DIR:~-1%"=="\" set "TARGET_DIR=%TARGET_DIR:~0,-1%"
for %%I in ("%TARGET_DIR%") do set "PROJECT_NAME=%%~nxI"
title 功能视图 - %PROJECT_NAME%
echo 项目目录：%TARGET_DIR%
echo 正在启动功能视图（按 Ctrl+C 或关闭窗口停止）...
%PY_CMD% "%VIEW_SCRIPT%" %*
if errorlevel 1 goto :run_failed
exit /b 0

:resolve_project
if exist "%~1\features\" goto :resolve_self
if /i "%~nx1"=="features" goto :resolve_parent
exit /b 0

:resolve_self
set "PROJECT_DIR=%~f1"
exit /b 0

:resolve_parent
for %%I in ("%~1\..") do set "PROJECT_DIR=%%~fI"
exit /b 0

:find_view_script
if "%~1"=="" exit /b 0
if exist "%~1" set "VIEW_SCRIPT=%~f1"
exit /b 0

:no_features
echo [错误] 未在脚本所在目录或其上级目录找到 features\ 目录。
echo 请将本脚本放在项目根目录或 features\ 目录内，或直接将项目目录拖到本脚本上。
pause
exit /b 1

:no_view_script
echo [错误] 未找到 feature-unit-development 技能的 scripts\view.py。
echo 请先安装该技能，或设置环境变量 FUDD_VIEW_SCRIPT 指向 view.py。
pause
exit /b 1

:no_python
echo [错误] 未检测到 Python 3.9+ 运行环境。
echo 请先安装 Python 3.9+ 并确保 py、python 或 conda 可用。
pause
exit /b 1

:run_failed
echo.
echo [错误] 功能视图异常退出。
pause
exit /b 1
