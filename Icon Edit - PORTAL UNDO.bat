@echo off
title Icon Edit - PORTAL UNDO
cd /d "C:\Users\abbod\Dropbox\File Processing (Don't Open)\ICON APP\abbode-icons" || (echo. & echo Could not find the icon app folder. Is Dropbox synced? & echo. & pause & exit /b 1)
echo ==================================================
echo   PORTAL UNDO  [puts back the files the last push replaced]
echo ==================================================
echo.
echo You will be shown which backup is used.
echo Then you will be asked to type  yes  to confirm.
echo.
python scripts\add_icons\add_icons.py --undo --apply
if errorlevel 1 (
  echo.
  echo ==================================================
  echo   NOT DONE.
  echo   The message above this one says why.
  echo ==================================================
) else (
  echo.
  echo ==================================================
  echo   Done. The saved files are back. Now hard-refresh the app:
  echo   Ctrl + Shift + R  in your browser.
  echo ==================================================
)
echo.
pause
