# -*- coding: utf-8 -*-
"""Offline installer for the project-owned Python ASR runtime."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


APP_ROOT = Path(__file__).resolve().parents[1]
LOCK = APP_ROOT / "python" / "requirements.lock"
EXPECTED_PYTHON = (3, 13, 7)


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(args: list[str], *, env: dict[str, str], cwd: Path) -> None:
    result = subprocess.run(
        args,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        check=False,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if result.returncode:
        raise SystemExit(result.returncode)


def clean_environment(temp_dir: Path) -> dict[str, str]:
    keys = ("SystemRoot", "WINDIR", "SystemDrive", "ComSpec", "PATHEXT", "PATH")
    env = {key: os.environ[key] for key in keys if key in os.environ}
    env.update(
        {
            "HOME": str(temp_dir),
            "USERPROFILE": str(temp_dir),
            "APPDATA": str(temp_dir / "appdata"),
            "LOCALAPPDATA": str(temp_dir / "localappdata"),
            "TEMP": str(temp_dir / "temp"),
            "TMP": str(temp_dir / "temp"),
            "PIP_CONFIG_FILE": os.devnull,
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONNOUSERSITE": "1",
        }
    )
    for name in ("appdata", "localappdata", "temp"):
        (temp_dir / name).mkdir(parents=True, exist_ok=True)
    return env


def main() -> None:
    parser = argparse.ArgumentParser(description="Install the locked offline ASR environment")
    parser.add_argument("--target", type=Path, default=APP_ROOT / "python" / "runtime")
    parser.add_argument("--wheels", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()

    if sys.version_info[:3] != EXPECTED_PYTHON or os.name != "nt":
        raise SystemExit("Use Windows CPython 3.13.7 to create this runtime")
    target = args.target.resolve()
    wheels = args.wheels.resolve()
    work = args.work.resolve()
    if target.exists():
        raise SystemExit(f"Target already exists, refusing to overwrite: {target}")
    if not wheels.is_dir() or not LOCK.is_file():
        raise SystemExit("Missing offline wheels or requirements.lock")
    work.mkdir(parents=True, exist_ok=False)
    env = clean_environment(work)

    run([sys.executable, "-I", "-B", "-X", "utf8", "-m", "venv", str(target)], env=env, cwd=work)
    python_exe = target / "Scripts" / "python.exe"
    pip = [str(python_exe), "-I", "-B", "-X", "utf8", "-m", "pip", "--isolated", "--disable-pip-version-check"]
    run(
        pip
        + [
            "install",
            "--no-index",
            "--find-links",
            str(wheels),
            "--only-binary=:all:",
            "--no-compile",
            "--require-hashes",
            "-r",
            str(LOCK),
        ],
        env=env,
        cwd=work,
    )
    run(pip + ["check"], env=env, cwd=work)
    run(
        [
            str(python_exe),
            "-I",
            "-B",
            "-X",
            "utf8",
            "-c",
            "import requests,imageio_ffmpeg,dashscope; assert callable(dashscope.MultiModalConversation.call); print('PYTHON_RUNTIME_OK')",
        ],
        env=env,
        cwd=work,
    )
    runtime_lock = target / "requirements.lock"
    shutil.copyfile(LOCK, runtime_lock)
    marker = {
        "format": 1,
        "pythonVersion": ".".join(map(str, EXPECTED_PYTHON)),
        "lockSha256": digest(runtime_lock),
    }
    (target / "pocket-python-runtime.json").write_text(
        json.dumps(marker, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(json.dumps({"ok": True, "python": str(python_exe), **marker}, ensure_ascii=False))


if __name__ == "__main__":
    main()
