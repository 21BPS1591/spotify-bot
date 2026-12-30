@echo off
rem Runs the bot and writes its console output to logs\bot.log.
rem Used by the Windows startup shortcut; "npm start" does the same in a visible window.
cd /d "%~dp0.."
if not exist logs mkdir logs
rem Start a fresh log once the old one passes 5 MB.
for %%F in (logs\bot.log) do if %%~zF GTR 5000000 move /y logs\bot.log logs\bot.old.log >nul
echo ---- started %date% %time% >> logs\bot.log
node src\index.js >> logs\bot.log 2>&1
