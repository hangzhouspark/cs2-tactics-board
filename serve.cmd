@echo off
chcp 65001 >nul
title CS2 战术板 · 本地服务
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [错误] 没有找到 Node.js。
  echo.
echo   战术板通过一个极简的本地静态服务运行：当前画布只暂存在浏览器缓存中，
echo   关闭服务时会自动清除缓存。请先安装 Node.js（https://nodejs.org），
echo   或直接双击 index.html 使用（直接打开不会保留任何缓存）。
  echo.
  pause
  exit /b 1
)

echo.
echo   正在启动本地服务 ...
node "%~dp0serve.js"

echo.
echo   服务已停止。
pause
