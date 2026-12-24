@echo off
chcp 65001 >nul
title 电子信息刷题工坊 - 平板/局域网模式

set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "VENV_PY=%BACKEND%\.venv\Scripts\python.exe"

if not exist "%VENV_PY%" (
    echo [错误] 未找到 Python 虚拟环境：%VENV_PY%
    echo 请先在 backend 目录执行：py -3.13 -m venv .venv 并安装 requirements.txt
    pause
    exit /b 1
)

echo ============================================================
echo 电子信息刷题工坊 - 平板 / 局域网模式
echo ============================================================
echo.
echo [安全提示]
echo 本项目目前没有登录或权限验证，只适合在可信的家庭/个人局域网内使用。
echo 请勿将此端口直接映射到公网；需要外网访问时建议使用 Tailscale 等私有组网。
echo.
echo 本机访问: http://127.0.0.1:8000
echo 平板访问: http://本机IPv4地址:8000
echo.
echo 本机 IPv4 地址（请选择 Wi-Fi / 以太网 / Tailscale 对应的地址）:
ipconfig | findstr /i "IPv4"
echo.
echo 如果 Windows 防火墙弹出提示，请只允许“专用网络”。
echo 平板与电脑需要处于同一 Wi-Fi 或同一个 Tailscale 网络。
echo 如果普通模式已启动，请先关闭那个窗口。
echo.

start "" cmd /c "timeout /t 2 >nul & start http://127.0.0.1:8000"

cd /d "%BACKEND%"
"%VENV_PY%" -m uvicorn main:app --host 0.0.0.0 --port 8000
pause