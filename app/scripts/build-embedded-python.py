# -*- coding: utf-8 -*-
"""Build and verify the project-owned portable CPython runtime, offline."""

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import zipfile


APP_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_LOCK = APP_ROOT / "python" / "requirements.lock"
DEFAULT_SOURCE_SCRIPT = APP_ROOT / "src" / "main" / "transcribe-audio.py"
PYTHON_VERSION = "3.13.7"
ARCHIVE_NAME = "python-3.13.7-embeddable-amd64.zip"
ARCHIVE_SHA256 = "e201b2da753a88c1af29d87f9f48af4d64a0fc8522a204ae672bd2c382496701"
TAS_ARCHIVE = "tas-ffmpeg-9.0.2-win64.zip"
TAS_SHA256 = "02c6b86f35b0988e3428169d80b3da54da1cea9e45f86ddb1518a33d86fd2651"
TAS_MANIFEST = APP_ROOT.parent / "docs/windows/ffmpeg/tas/manifest.json"
TAS_MANIFEST_SHA256 = "a1751282b1f804bdb69fa51d7ce371b02553b878526e6a293594c55d4dcba128"
WHEEL_FFMPEG = "imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe"
EXPECTED_WHEEL_COUNT = 41
REQUIRED_ARCHIVE_FILES = {
    "LICENSE.txt",
    "python.exe",
    "python3.dll",
    "python313.dll",
    "python313.zip",
    "python313._pth",
    "_socket.pyd",
    "_ssl.pyd",
    "_sqlite3.pyd",
    "_ctypes.pyd",
    "libcrypto-3.dll",
    "libffi-8.dll",
    "libssl-3.dll",
    "sqlite3.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll",
}
LOCK_LINE = re.compile(
    r"^([A-Za-z0-9_.-]+)==([^\s]+)\s+--hash=sha256:([0-9a-fA-F]{64})$"
)


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def normalized_name(value: str) -> str:
    return re.sub(r"[-_.]+", "-", value).lower()


def parse_lock(lock_path: Path) -> dict[str, tuple[str, str]]:
    if not lock_path.is_file():
        raise FileNotFoundError(f"requirements.lock is missing: {lock_path}")
    result = {}
    for line_number, raw in enumerate(lock_path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = LOCK_LINE.fullmatch(line)
        if not match:
            raise ValueError(f"unsupported requirements.lock line {line_number}: {raw}")
        name, version, expected_hash = match.groups()
        key = normalized_name(name)
        if key in result:
            raise ValueError(f"duplicate locked project: {name}")
        result[key] = (version, expected_hash.lower())
    if len(result) != EXPECTED_WHEEL_COUNT:
        raise ValueError(
            f"requirements.lock must contain exactly {EXPECTED_WHEEL_COUNT} projects; got {len(result)}"
        )
    return result


def wheel_identity(path: Path) -> tuple[str, str]:
    parts = path.name[:-4].split("-") if path.name.lower().endswith(".whl") else []
    if len(parts) < 5:
        raise ValueError(f"invalid wheel filename: {path.name}")
    return normalized_name(parts[0]), parts[1]


def compatible_tag(tag: str) -> bool:
    try:
        python_tag, abi_tag, platform_tag = tag.split("-", 2)
    except ValueError:
        return False
    if platform_tag not in {"any", "win_amd64"}:
        return False
    if python_tag == "py3":
        return abi_tag == "none"
    if python_tag == "cp313":
        return abi_tag in {"cp313", "abi3", "none"}
    match = re.fullmatch(r"cp3(\d{2})", python_tag)
    return bool(match and abi_tag == "abi3" and int(match.group(1)) <= 13)


def verify_wheel_tags(wheel: Path) -> None:
    try:
        with zipfile.ZipFile(wheel) as archive:
            wheel_metadata = [name for name in archive.namelist() if name.endswith(".dist-info/WHEEL")]
            if len(wheel_metadata) != 1:
                raise ValueError(f"wheel has no unique WHEEL metadata: {wheel.name}")
            metadata = archive.read(wheel_metadata[0]).decode("utf-8")
    except zipfile.BadZipFile as exc:
        raise ValueError(f"invalid wheel ZIP: {wheel.name}") from exc
    tags = [line[5:].strip() for line in metadata.splitlines() if line.startswith("Tag: ")]
    if not tags or not any(compatible_tag(tag) for tag in tags):
        raise ValueError(f"incompatible wheel for CPython 3.13 x64 Windows: {wheel.name}")


def verify_wheels(lock_path: Path, wheels_dir: Path) -> list[Path]:
    locked = parse_lock(lock_path)
    if not wheels_dir.is_dir():
        raise FileNotFoundError(f"wheel directory is missing: {wheels_dir}")
    wheel_paths = sorted(wheels_dir.glob("*.whl"), key=lambda item: item.name.lower())
    found = {}
    for wheel in wheel_paths:
        name, version = wheel_identity(wheel)
        if name in found:
            raise ValueError(f"duplicate wheel project: {name}")
        found[name] = (version, wheel)
    missing = sorted(set(locked) - set(found))
    extra = sorted(set(found) - set(locked))
    if missing:
        raise ValueError(f"missing locked wheels: {', '.join(missing)}")
    if extra:
        raise ValueError(f"extra unlocked wheels: {', '.join(extra)}")
    for name, (expected_version, expected_hash) in locked.items():
        actual_version, wheel = found[name]
        if actual_version != expected_version:
            raise ValueError(
                f"wheel version mismatch for {name}: expected {expected_version}, got {actual_version}"
            )
        actual_hash = digest(wheel)
        if actual_hash != expected_hash:
            raise ValueError(
                f"wheel SHA-256 mismatch for {wheel.name}: expected {expected_hash}, got {actual_hash}"
            )
        verify_wheel_tags(wheel)
    return wheel_paths


def _validated_members(archive: zipfile.ZipFile) -> list[zipfile.ZipInfo]:
    members = archive.infolist()
    for member in members:
        path = PurePosixPath(member.filename.replace("\\", "/"))
        mode = member.external_attr >> 16
        if (
            not member.filename
            or path.is_absolute()
            or ".." in path.parts
            or (mode and stat.S_ISLNK(mode))
        ):
            raise ValueError(f"unsafe ZIP member: {member.filename}")
    return members


def safe_extract_zip(archive_path: Path, destination: Path) -> None:
    if destination.exists():
        raise FileExistsError(f"destination already exists: {destination}")
    try:
        with zipfile.ZipFile(archive_path) as archive:
            members = _validated_members(archive)
            destination.mkdir(parents=True)
            archive.extractall(destination, members)
    except Exception:
        if destination.exists():
            shutil.rmtree(destination)
        raise


def verify_archive(archive_path: Path) -> None:
    if archive_path.name != ARCHIVE_NAME:
        raise ValueError(f"official archive filename must be {ARCHIVE_NAME}")
    if not archive_path.is_file():
        raise FileNotFoundError(f"official archive is missing: {archive_path}")
    actual_hash = digest(archive_path)
    if actual_hash != ARCHIVE_SHA256:
        raise ValueError(
            f"official archive SHA-256 mismatch: expected {ARCHIVE_SHA256}, got {actual_hash}"
        )
    try:
        with zipfile.ZipFile(archive_path) as archive:
            members = _validated_members(archive)
            names = {PurePosixPath(member.filename).name for member in members if not member.is_dir()}
    except zipfile.BadZipFile as exc:
        raise ValueError("official archive is not a valid ZIP") from exc
    missing = sorted(REQUIRED_ARCHIVE_FILES - names)
    if missing:
        raise ValueError(f"official archive is missing required files: {', '.join(missing)}")


def _wheel_destination(member_name: str, target: Path, scripts: Path, site_packages: Path) -> Path | None:
    path = PurePosixPath(member_name.replace("\\", "/"))
    if not path.parts or member_name.endswith("/"):
        return None
    data_index = next((index for index, part in enumerate(path.parts) if part.endswith(".data")), None)
    if data_index is None:
        return site_packages.joinpath(*path.parts)
    if data_index != 0 or len(path.parts) < 3:
        raise ValueError(f"unsupported wheel .data layout: {member_name}")
    scheme = path.parts[1]
    relative = path.parts[2:]
    if scheme in {"purelib", "platlib"}:
        return site_packages.joinpath(*relative)
    if scheme == "scripts":
        return scripts.joinpath(*relative)
    if scheme == "data":
        return target.joinpath(*relative)
    if scheme == "headers":
        return None
    raise ValueError(f"unsupported wheel install scheme {scheme}: {member_name}")


def verify_tas_archive(archive: Path) -> None:
    if archive.name != TAS_ARCHIVE or not archive.is_file() or archive.is_symlink():
        raise FileNotFoundError(f"missing offline archive: {TAS_ARCHIVE}")
    if digest(archive) != TAS_SHA256:
        raise ValueError(f"TAS SHA-256 mismatch: {archive}")


def tas_files() -> dict[str, str]:
    if digest(TAS_MANIFEST) != TAS_MANIFEST_SHA256:
        raise ValueError("TAS manifest SHA-256 mismatch")
    manifest = json.loads(TAS_MANIFEST.read_text(encoding="utf-8"))
    return {PurePosixPath(name).name: value for name, value in manifest["artifacts_sha256"].items()
            if name == "bin/ffmpeg.exe" or name.endswith(".dll")}


def install_tas(archive: Path, folder: Path) -> None:
    folder.mkdir()
    with zipfile.ZipFile(archive) as package:
        for name in tas_files():
            with package.open(f"{archive.stem}/bin/{name}") as src, (folder / name).open("xb") as dst:
                shutil.copyfileobj(src, dst)


def verify_tas_files(folder: Path) -> None:
    expected = tas_files()
    if folder.resolve() != folder or not folder.is_dir() or {p.name for p in folder.iterdir()} != set(expected):
        raise ValueError("TAS runtime file set mismatch")
    for name, value in expected.items():
        path = folder / name
        if path.is_symlink() or not path.is_file() or digest(path) != value:
            raise ValueError(f"TAS SHA-256 mismatch: {name}")


def install_wheels(wheels: list[Path], target: Path) -> None:
    scripts = target / "Scripts"
    site_packages = scripts / "Lib" / "site-packages"
    site_packages.mkdir(parents=True)
    installed = set()
    for wheel in wheels:
        with zipfile.ZipFile(wheel) as archive:
            # The pinned wheel remains untouched. Only omit its bundled executable from this install.
            imageio = wheel.name.startswith("imageio_ffmpeg-")
            if imageio and WHEEL_FFMPEG not in archive.namelist():
                raise ValueError("unexpected imageio-ffmpeg wheel layout")
            for member in _validated_members(archive):
                if imageio and member.filename == WHEEL_FFMPEG:
                    continue
                destination = _wheel_destination(member.filename, target, scripts, site_packages)
                if destination is None:
                    continue
                relative = destination.relative_to(target)
                key = str(relative).lower()
                if key in installed or destination.exists():
                    raise ValueError(f"wheel file collision at {relative}")
                installed.add(key)
                destination.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(member) as source, destination.open("wb") as output:
                    if imageio and member.filename.endswith(".dist-info/RECORD"):
                        prefix = (WHEEL_FFMPEG + ",").encode("utf-8")
                        output.writelines(line for line in source if not line.startswith(prefix))
                    else:
                        shutil.copyfileobj(source, output)


def clean_environment(temp_dir: Path, scripts: Path) -> dict[str, str]:
    keys = ("SystemRoot", "WINDIR", "SystemDrive", "ComSpec", "PATHEXT")
    env = {key: os.environ[key] for key in keys if key in os.environ}
    env.update(
        {
            "PATH": str(scripts),
            "IMAGEIO_FFMPEG_EXE": str(scripts / "ffmpeg-tas" / "ffmpeg.exe"),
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
            "PYTHONPATH": str(temp_dir / "must-not-load"),
        }
    )
    for name in ("appdata", "localappdata", "temp", "must-not-load"):
        (temp_dir / name).mkdir(parents=True, exist_ok=True)
    (temp_dir / "must-not-load" / "sitecustomize.py").write_text(
        "raise RuntimeError('external user path loaded')\n", encoding="utf-8"
    )
    (temp_dir / "must-not-load" / "requests.py").write_text(
        "raise RuntimeError('external requests fallback loaded')\n", encoding="utf-8"
    )
    return env


def runtime_probe(target: Path, source_script: Path, probe_dir: Path) -> dict:
    scripts = target / "Scripts"
    python_exe = scripts / "python.exe"
    if not source_script.is_file():
        raise FileNotFoundError(f"production transcription script is missing: {source_script}")
    probe = r'''
import ctypes, importlib.metadata, json, pathlib, re, runpy, socket, sqlite3, ssl, subprocess, sys, zlib
import certifi, cryptography, dashscope, imageio_ffmpeg, requests
base = pathlib.Path(sys.executable).resolve().parent
allowed = {base, base / "python313.zip", base / "Lib" / "site-packages"}
actual = {pathlib.Path(item).resolve() for item in sys.path if item}
assert actual <= allowed, (actual, allowed)
assert sys.version_info[:3] == (3, 13, 7)
assert sys.flags.isolated == 1 and sys.flags.no_user_site == 1
normalize = lambda value: re.sub(r"[-_.]+", "-", value).lower()
expected_distributions = set(json.loads(sys.argv[2]))
installed_distributions = {
    normalize(distribution.metadata["Name"])
    for distribution in importlib.metadata.distributions(path=[str(base / "Lib" / "site-packages")])
}
assert installed_distributions == expected_distributions, (installed_distributions, expected_distributions)
for module in (requests, dashscope, imageio_ffmpeg, cryptography, certifi):
    pathlib.Path(module.__file__).resolve().relative_to(base)
ffmpeg = pathlib.Path(imageio_ffmpeg.get_ffmpeg_exe()).resolve()
assert ffmpeg == base / "ffmpeg-tas" / "ffmpeg.exe"
ffmpeg_result = subprocess.run([str(ffmpeg), "-version"], stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8",
    errors="replace", timeout=20, check=False)
assert ffmpeg_result.returncode == 0, ffmpeg_result.stdout[-500:]
assert "9.0.2-tas" in ffmpeg_result.stdout.splitlines()[0], ffmpeg_result.stdout[:200]
connection = sqlite3.connect(":memory:")
assert connection.execute("select 1").fetchone() == (1,)
connection.close()
context = ssl.create_default_context(cafile=certifi.where())
assert context.minimum_version >= ssl.TLSVersion.TLSv1_2
assert socket.socket and ctypes.CDLL and zlib.compress(b"portable")
runpy.run_path(sys.argv[1], run_name="portable_transcribe_probe")
print(json.dumps({
    "ok": True,
    "python": sys.version.split()[0],
    "executable": str(pathlib.Path(sys.executable).resolve()),
    "sysPath": sorted(str(item) for item in actual),
    "openssl": ssl.OPENSSL_VERSION,
    "cryptography": cryptography.__version__,
    "ffmpeg": str(ffmpeg),
}, ensure_ascii=False))
'''
    result = subprocess.run(
        [
            str(python_exe),
            "-I",
            "-B",
            "-X",
            "utf8",
            "-c",
            probe,
            str(source_script.resolve()),
            json.dumps(sorted(parse_lock(target / "requirements.lock"))),
        ],
        cwd=probe_dir,
        env=clean_environment(probe_dir, scripts),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if result.returncode:
        raise RuntimeError(
            f"portable runtime probe failed ({result.returncode})\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}"
        )
    return json.loads(result.stdout.strip())


def verify_target(target: Path, source_script: Path, probe_dir: Path) -> dict:
    target = target.resolve()
    lock_path = target / "requirements.lock"
    marker_path = target / "pocket-python-runtime.json"
    scripts = target / "Scripts"
    if not lock_path.is_file() or not marker_path.is_file():
        raise ValueError("portable runtime contract files are missing")
    marker = json.loads(marker_path.read_text(encoding="utf-8"))
    if marker.get("format") != 1 or marker.get("portable") is not True:
        raise ValueError("portable runtime marker format is invalid")
    if marker.get("pythonVersion") != PYTHON_VERSION or marker.get("lockSha256") != digest(lock_path):
        raise ValueError("portable runtime marker does not match its runtime or lock")
    missing = sorted(name for name in REQUIRED_ARCHIVE_FILES if not (scripts / name).is_file())
    if missing:
        raise ValueError(f"portable runtime is missing CPython files: {', '.join(missing)}")
    pth = (scripts / "python313._pth").read_text(encoding="utf-8").splitlines()
    if pth != ["python313.zip", ".", r"Lib\site-packages", "import site"]:
        raise ValueError("python313._pth is not the pinned relative portable layout")
    if (target / "pyvenv.cfg").exists() or list(target.rglob("*.pyc")) or list(target.rglob("__pycache__")):
        raise ValueError("portable runtime contains venv metadata or bytecode cache")
    unexpected_pth = [path for path in target.rglob("*.pth") if path.name != "python313._pth"]
    if unexpected_pth:
        raise ValueError(f"portable runtime contains executable .pth files: {unexpected_pth}")
    verify_tas_files(scripts / "ffmpeg-tas")
    if list((scripts / "Lib/site-packages/imageio_ffmpeg").rglob("*.exe")):
        raise ValueError("unexpected extra FFmpeg in imageio-ffmpeg")
    return runtime_probe(target, source_script, probe_dir)


def verify_inputs(archive: Path, wheels: Path, lock: Path) -> dict:
    verify_archive(archive)
    verify_tas_archive(archive.parent / TAS_ARCHIVE)
    wheel_paths = verify_wheels(lock, wheels)
    return {
        "ok": True,
        "archive": str(archive.resolve()),
        "archiveSha256": ARCHIVE_SHA256,
        "tasSha256": TAS_SHA256,
        "lock": str(lock.resolve()),
        "lockSha256": digest(lock),
        "wheelCount": len(wheel_paths),
    }


def promote_stage(stage: Path, target: Path) -> None:
    if target.exists():
        raise FileExistsError(f"target already exists; refusing to overwrite: {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        stage.rename(target)
    except PermissionError:
        # Windows may briefly retain mapped executable/DLL handles after the probe.
        # Copy to the new destination without deleting the verified work evidence.
        shutil.copytree(stage, target, copy_function=shutil.copy2)


def build_runtime(archive: Path, wheels: Path, lock: Path, target: Path, work: Path, source_script: Path) -> dict:
    inputs = verify_inputs(archive, wheels, lock)
    target = target.resolve()
    work = work.resolve()
    if target.exists():
        raise FileExistsError(f"target already exists; refusing to overwrite: {target}")
    if work.exists():
        raise FileExistsError(f"work directory already exists; refusing stale build state: {work}")
    if target == work or target in work.parents or work in target.parents:
        raise ValueError("target and work must be separate sibling locations")
    work.mkdir(parents=True)
    stage = work / "runtime"
    scripts = stage / "Scripts"
    safe_extract_zip(archive, scripts)
    (scripts / "python313._pth").write_text(
        "python313.zip\n.\nLib\\site-packages\nimport site\n", encoding="utf-8", newline="\n"
    )
    install_wheels(verify_wheels(lock, wheels), stage)
    install_tas(archive.parent / TAS_ARCHIVE, scripts / "ffmpeg-tas")
    shutil.copyfile(lock, stage / "requirements.lock")
    marker = {
        "format": 1,
        "pythonVersion": PYTHON_VERSION,
        "lockSha256": digest(stage / "requirements.lock"),
        "portable": True,
    }
    (stage / "pocket-python-runtime.json").write_text(
        json.dumps(marker, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    probe_dir = work / "probe"
    probe_dir.mkdir()
    probe = verify_target(stage, source_script, probe_dir)
    promote_stage(stage, target)
    final_probe_dir = work / "final-probe"
    final_probe_dir.mkdir()
    final_probe = verify_target(target, source_script, final_probe_dir)
    report = {**inputs, **marker, "target": str(target), "probe": probe, "finalProbe": final_probe}
    (work / "build-report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    return report


def make_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    inputs = commands.add_parser("verify-inputs", help="verify the pinned official ZIP, lock, and wheels")
    inputs.add_argument("--archive", type=Path, required=True)
    inputs.add_argument("--wheels", type=Path, required=True)
    inputs.add_argument("--lock", type=Path, default=DEFAULT_LOCK)

    build = commands.add_parser("build", help="build and probe a new portable runtime")
    build.add_argument("--archive", type=Path, required=True)
    build.add_argument("--wheels", type=Path, required=True)
    build.add_argument("--target", type=Path, required=True)
    build.add_argument("--work", type=Path, required=True)
    build.add_argument("--lock", type=Path, default=DEFAULT_LOCK)
    build.add_argument("--source-script", type=Path, default=DEFAULT_SOURCE_SCRIPT)

    verify = commands.add_parser("verify", help="probe an already-built portable runtime")
    verify.add_argument("--target", type=Path, required=True)
    verify.add_argument("--source-script", type=Path, default=DEFAULT_SOURCE_SCRIPT)
    verify.add_argument("--work", type=Path, required=True)
    return parser


def main() -> None:
    args = make_parser().parse_args()
    if args.command == "verify-inputs":
        result = verify_inputs(args.archive.resolve(), args.wheels.resolve(), args.lock.resolve())
    elif args.command == "build":
        result = build_runtime(
            args.archive,
            args.wheels,
            args.lock,
            args.target,
            args.work,
            args.source_script,
        )
    else:
        work = args.work.resolve()
        if work.exists():
            raise FileExistsError(f"verification work directory already exists: {work}")
        work.mkdir(parents=True)
        result = verify_target(args.target, args.source_script, work)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
