@echo off
chcp 65001 >nul
title dsh plugin permission fix
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0fix-acl.ps1"
