@echo off
rem Stops a bot that is running in the background.
cd /d "%~dp0.."
if not exist cache\bot.pid (
  echo The bot is not running.
  exit /b 0
)
set /p BOTPID=<cache\bot.pid
taskkill /PID %BOTPID% /T /F >nul 2>&1 && (echo Bot stopped.) || (echo The bot was not running.)
del cache\bot.pid >nul 2>&1
