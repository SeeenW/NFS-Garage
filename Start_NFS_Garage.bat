@echo off
setlocal
cd /d "%~dp0"
title NFS GARAGE

set "PY="
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python313\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python310\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python310\python.exe"
if not defined PY (
  for /f "delims=" %%i in ('where python 2^>nul') do if not defined PY set "PY=%%i"
)
if not defined PY (
  for /f "delims=" %%i in ('where py 2^>nul') do if not defined PY set "PY=%%i"
)
if not defined PY (
  echo.
  echo [ERROR] Python was not found. Please install Python 3.10+ and add it to PATH.
  pause
  exit /b 1
)

"%PY%" -c "import PIL" >nul 2>nul
if errorlevel 1 (
  echo Installing Pillow for texture conversion ...
  "%PY%" -m pip install pillow
)

"%PY%" server.py %*
if errorlevel 1 (
  echo.
  echo The server exited with an error. See the messages above.
  pause
)
endlocal
