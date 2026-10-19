@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 启动 OpenCode 用量面板...
echo 浏览器打开 http://127.0.0.1:8787
npm start
pause
