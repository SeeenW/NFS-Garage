@echo off
setlocal
cd /d "%~dp0"
title Build NFS Garage portable release

where pyinstaller >nul 2>nul
if errorlevel 1 (
  echo [ERROR] PyInstaller not found. Install it first: pip install pyinstaller
  pause
  exit /b 1
)

if exist build rmdir /s /q build
if exist dist rmdir /s /q dist

python -m PyInstaller --noconfirm --clean --onefile --console ^
  --name "NFS Garage" ^
  --add-data "app;app" ^
  --add-data "blender/import_car.py;blender" ^
  --add-data "assets/carbon;assets/carbon" ^
  --hidden-import tkinter ^
  --hidden-import tkinter.filedialog ^
  --hidden-import tkinter.messagebox ^
  server.py
if errorlevel 1 (
  echo.
  echo [ERROR] Build failed.
  pause
  exit /b 1
)

echo.
echo ============================================================
echo  Built portable executable: dist\NFS Garage.exe
echo  Zip it together with a short README/usage note for release.
echo ============================================================
pause
endlocal
