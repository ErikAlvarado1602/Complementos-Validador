@echo off
title Simulador de PLC (pruebas)
cd /d "%~dp0"
start "" http://localhost:8090
node simulador.js
pause
