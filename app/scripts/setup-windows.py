"""首次安装 Windows 源码依赖。只接受新目录，复用转写安装器及原有检查。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import zipfile

APP = Path(__file__).resolve().parents[1]
ROOT = APP.parent
MODULES = APP / "node_modules"
ELECTRON = MODULES / "electron"
PYTHON = APP / "python" / "runtime"
INSTALLER = APP / "scripts" / "install-python-runtime.py"
LOCK = APP / "python" / "requirements.lock"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def output(*cmd):
    return subprocess.check_output(cmd, cwd=APP, encoding="utf-8").strip()


def prepare_hook(install):
    repo = ROOT / ".git"
    if not repo.exists():
        print("源码快照没有 .git，跳过本机提交钩子。")
        return
    hook = repo / "hooks" / "pre-commit"
    # 不覆盖已有钩子，不给 worktree 或自定义钩子目录写文件。
    if install and not os.path.lexists(hook):
        require(repo.is_dir() and repo.resolve() == repo and hook.parent.resolve() == hook.parent,
                "请在普通克隆中安装钩子。")
        query = subprocess.run(["git", "config", "--get", "core.hooksPath"], cwd=ROOT, capture_output=True)
        require(query.returncode == 1, "请先核对 Git 的 hooksPath，未写入钩子。")
        actual = Path(output("git", "rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-commit"))
        require(actual == hook, "钩子目录与项目不一致。")
        hook.parent.mkdir(exist_ok=True)
        template = (APP / "scripts" / "pre-commit").read_bytes().replace(b"\r\n", b"\n")
        with hook.open("xb") as dest:
            dest.write(template)
    subprocess.run(["node", "scripts/check-local-hook.js"], cwd=APP, check=True)


def check_installed(node, version):
    dist = ELECTRON / "dist"
    require((dist / "electron.exe").is_file() and (ELECTRON / "path.txt").read_text() == "electron.exe"
            and (dist / "version").read_text().strip().lstrip("v") == version,
            "Electron 运行文件缺失或版本不匹配。")
    python = PYTHON / "Scripts" / "python.exe"
    require(python.is_file() and LOCK.read_bytes() == (PYTHON / "requirements.lock").read_bytes(),
            "请安装本项目锁定的转写环境。")
    resolved = output(node, "-e", "console.log(require('./src/main/video-transcriber').resolvePythonExecutable({}))")
    require(Path(resolved) == python, "实际转写入口没有选中项目 Python，请核对 POCKET_PYTHON_EXE。")
    output(python, "-I", "-B", "-c", "import requests, dashscope, imageio_ffmpeg")
    print(f"Electron {version} 与项目转写环境已就绪。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="核验已有安装")
    mode.add_argument("--install", action="store_true", help="联网安装到全新源码目录")
    mode.add_argument("--offline", type=Path, help="从指定离线包安装")
    parser.add_argument("--install-hook", action="store_true", help="为普通克隆补装缺失的提交钩子")
    args = parser.parse_args()
    require(not (args.check and args.install_hook), "检查模式不写入钩子。")
    expected = runpy.run_path(str(INSTALLER))["EXPECTED_PYTHON"]
    require(os.name == "nt" and sys.implementation.name == "cpython" and sys.version_info[:3] == expected
            and sys.maxsize > 2**32, "请用 Windows x64 CPython " + ".".join(map(str, expected)))
    for tool in ["node.exe", "python.exe", "git.exe", "powershell.exe"]:
        require(shutil.which(tool), f"请将 {tool} 加入当前终端 PATH。")
    node = Path(shutil.which("node.exe"))
    npm = node.parent / "node_modules" / "npm" / "bin" / "npm-cli.js"
    require(npm.is_file(), "请安装带 npm 的标准 Node.js。")
    require(output(node, "-p", "process.arch") == "x64" and
            tuple(map(int, output(node, "-p", "process.versions.node").split("."))) >= (22, 19, 0),
            "请安装 Node.js x64 22.19.0 或更高版本。")
    version = json.loads((APP / "package-lock.json").read_text("utf8"))["packages"]["node_modules/electron"]["version"]
    local = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local")) / "douyin-open-cli/bin/douyin-open-cli.exe"
    cli = os.environ.get("DOUYIN_OPEN_CLI_BIN") or (local if local.is_file() else shutil.which("douyin-open-cli.exe"))
    if cli and Path(cli).is_absolute() and Path(cli).is_file():
        print("已找到抖音 CLI 文件，未验证登录。")
    else:
        print("未找到抖音 CLI，自动同步不可用。请按 README 安装后重开终端。")
    if not args.check:
        for dest in [MODULES, PYTHON]:
            require(not os.path.lexists(dest) and dest.resolve() == dest, f"拒绝覆盖已有目录或链接 {dest}")
    prepare_hook(args.install_hook)
    if not args.check:
        ci = [node, npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"]
        with tempfile.TemporaryDirectory(prefix="pocket-setup-") as directory:
            work = Path(directory)
            wheels = work / "wheels"
            if args.offline:
                kit = args.offline.resolve()
                wheels = kit / "wheels"
                archive = kit / f"electron-v{version}-win32-x64.zip"
                require(archive.is_file() and wheels.is_dir() and (kit / "cache").is_dir(),
                        "离线包缺少 Electron 压缩包、wheels 或 cache。")
                ci += ["--offline", "--cache", kit / "cache"]
            subprocess.run(ci, cwd=APP, check=True)
            if args.offline:
                checksums = json.loads((ELECTRON / "checksums.json").read_text("utf8"))
                with archive.open("rb") as stream:
                    require(hashlib.file_digest(stream, "sha256").hexdigest() == checksums[archive.name],
                            "Electron 离线包散列不符。")
                    stream.seek(0)
                    with zipfile.ZipFile(stream) as package:
                        package.extractall(ELECTRON / "dist")
                (ELECTRON / "path.txt").write_text("electron.exe", encoding="ascii")
            else:
                subprocess.run([node, "scripts/ensure-electron-bin.js"], cwd=APP, check=True)
                subprocess.run([sys.executable, "-I", "-B", "-m", "pip", "--isolated", "download",
                                "--require-hashes", "--only-binary=:all:", "-r", LOCK, "-d", wheels], check=True)
            subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", INSTALLER,
                            "--wheels", wheels, "--work", work / "install"], cwd=APP, check=True)
    check_installed(node, version)
    subprocess.run([node, npm, "run", "check"], cwd=APP, check=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError, zipfile.BadZipFile) as exc:
        raise SystemExit(f"环境检查或安装失败。请保留现场，改用新目录重试。{exc}") from None
