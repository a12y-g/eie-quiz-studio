@echo off
chcp 65001 >nul
title 电子信息刷题工坊

set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "VENV_PY=%BACKEND%\.venv\Scripts\python.exe"

if not exist "%VENV_PY%" (
    echo [错误] 未找到 Python 虚拟环境：%VENV_PY%
    echo 请先在 backend 目录执行：py -3.13 -m venv .venv 并安装 requirements.txt
    pause
    exit /b 1
)

echo 正在启动本地刷题服务（仅本机 127.0.0.1:8000 可访问）...
start "" cmd /c "timeout /t 2 >nul & start http://127.0.0.1:8000"

cd /d "%BACKEND%"
"%VENV_PY%" -m uvicorn main:app --host 127.0.0.1 --port 8000
pause
