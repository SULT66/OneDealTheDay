#!/usr/bin/env python3
"""Receive remote start requests independently of the Diana controller."""
import argparse
import base64
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import time

from odd_live_supervisor import load_worker_config, post_json

CONTROL_TASK = "ODD Live Button Control"
RECOVERY_PATH = "/api/odd-tv/worker/connect"


def windows_tool(name):
    fallback = Path("/mnt/c/Windows/System32")
    if name == "powershell.exe":
        fallback /= "WindowsPowerShell/v1.0"
    fallback /= name
    executable = shutil.which(name) or (str(fallback) if fallback.is_file() else None)
    if executable is None:
        raise RuntimeError(f"Windows interop is unavailable: {name}")
    return executable


def run_recovery():
    base, key = load_worker_config()
    scheduler = windows_tool("schtasks.exe")
    acknowledgement = {}
    while True:
        try:
            response = post_json(base, RECOVERY_PATH, key, acknowledgement)
            acknowledgement = {}
            start_id = response.get("start_id")
            if isinstance(start_id, str) and re.fullmatch(r"[0-9a-f-]{36}", start_id):
                try:
                    result = subprocess.run(
                        [scheduler, "/Run", "/TN", CONTROL_TASK],
                        timeout=12, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        check=False,
                    )
                    accepted = result.returncode == 0
                except (OSError, subprocess.TimeoutExpired):
                    accepted = False
                acknowledgement = {"completed_id": start_id, "accepted": accepted}
        except (OSError, ValueError) as exc:
            print(f"Diana remote starter could not poll: {type(exc).__name__}", file=sys.stderr, flush=True)
        time.sleep(8)


def install():
    load_worker_config()
    distro = os.environ.get("WSL_DISTRO_NAME", "")
    user = pwd.getpwuid(os.getuid()).pw_name
    if not re.fullmatch(r"[\w.-]+", distro) or os.getuid() == 0:
        raise RuntimeError("Run setup as the regular Diana user in Ubuntu on Windows.")
    arguments = subprocess.list2cmdline([
        "-d", distro, "-u", user, "--", str(Path(sys.executable).resolve()),
        str(Path(__file__).resolve()),
    ])
    script = r"""
$ErrorActionPreference = 'Stop'
$null = Get-ScheduledTask -TaskName 'ODD Live Button Control' -TaskPath '\'
$name = 'ODD Live Remote Starter'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wsl.exe') -Argument '__ARGS__'
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$retry = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger @($logon,$retry) -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name -TaskPath '\'
Write-Output 'Diana remote starter registered. Check ODD Live TV for its connection status.'
""".replace("__ARGS__", arguments.replace("'", "''"))
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    subprocess.run([
        windows_tool("powershell.exe"), "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded,
    ], check=True, timeout=90)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--install", action="store_true", help="Register the Windows background task once.")
    args = parser.parse_args()
    if args.install:
        install()
    else:
        run_recovery()
