@echo off
REM Disabled by product owner, 2026-12-25: commits and pushes need explicit approval.
exit /b 0
REM ponytail: auto-sync to GitHub. Commit fails harmlessly when nothing changed.
cd /d "%~dp0.."
git add -A
git commit -q -m "auto: sync" >nul 2>&1
git push -q origin HEAD
exit /b 0
