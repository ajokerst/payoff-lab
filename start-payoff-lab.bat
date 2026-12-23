@echo off
title Payoff Lab - start
cd /d "%~dp0"
echo Building and starting Payoff Lab (first build takes a few minutes)...
docker compose up -d --build --remove-orphans > start-log.txt 2>&1
type start-log.txt
echo.
docker compose ps >> start-log.txt 2>&1
docker compose ps
echo.
echo Open http://localhost:8097 to check it. Admin page: http://localhost:8097/admin
pause
