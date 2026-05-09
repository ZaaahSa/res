@echo off
echo ====================================
echo   F-Chat KoboldCPP Bot - Setup
echo ====================================

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed or not in PATH.
    echo         Download it from https://nodejs.org/ ^(LTS version^)
    pause
    exit /b 1
)

echo [OK] Node.js found.

if not exist "config.json" (
    echo.
    echo [SETUP] config.json not found.
    echo         Copying config.example.json to config.json...
    copy config.example.json config.json
    echo.
    echo [!] Please open config.json and fill in your details before running start.bat
    echo     - fchat.account       ^(your F-List username^)
    echo     - fchat.password      ^(your F-List password^)
    echo     - fchat.characterName ^(the character this bot will run as^)
    echo     - persona.systemPrompt ^(your character's persona^)
    echo.
    pause
    exit /b 0
)

echo [OK] config.json found.
echo.

if not exist "node_modules" (
    echo [Setup] Installing dependencies...
    npm install
    if %errorlevel% neq 0 (
        echo [ERROR] npm install failed. Make sure Node.js is installed correctly.
        pause
        exit /b 1
    )
    echo [OK] Dependencies installed.
    echo.
)

echo Starting bot...
echo Press Ctrl+C to stop.
echo.
node bot.js
pause
