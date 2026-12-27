@echo off
setlocal
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_V8_COVERAGE="
set "NODE_EXTRA_CA_CERTS="
set "ELECTRON_RUN_AS_NODE="
node "%~dp0run-isolated.js" --all
exit /b %ERRORLEVEL%
