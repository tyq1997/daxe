@echo off
set DAEX_TEST_MODE=1
cd /d "%~dp0..\apps\desktop"
start "" "%~dp0..\node_modules\electron\dist\electron.exe" .
