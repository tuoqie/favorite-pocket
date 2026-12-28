# 从源码安装收藏口袋 · Windows x64

这份说明给能在用户电脑上操作终端的 AI，也可手动执行。目标是**在用户本机构建自用版**，让本人之后双击快捷方式使用。源码包不附带 Windows 成品、系统安装器、运行库或下载缓存。只想了解步骤时，先看[首页](../README.md)。

## 1　先确认范围

- 仅适用于全新安装。先核对源码来源，有独立校验值时核对 ZIP 的 SHA-256。完整解压，找到同时有 `README.md`、`docs` 和 `app` 的根目录。保留隐藏文件、许可原文和行尾。使用无 `.git` 的源码快照，勿在日常项目或旧版上执行。
- 先说明下载来源、占用空间、临时目录、最终安装目录和快捷方式名称，征得本人同意。已获明确授权的步骤不重复询问。有旧安装或同名快捷方式时，停在放置程序之前，先安排迁移与备份。不得覆盖、卸载或关闭旧版。
- 用普通权限、全新的本地可写目录和单独的 PowerShell 窗口，路径尽量短。安装需要能显示窗口的 Windows 桌面会话，预留数 GB 空间。先核对环境变量、代理和镜像冲突。只检查变量名是否存在，不读取或显示凭据。尤其留意 `SILICONFLOW_API_KEY` 和 `DASHSCOPE_API_KEY`，日常版可使用已有语音密钥，不要替用户修改这些变量。不得代替用户登录、接受协议、读取个人数据或替用户填写密钥。禁止关闭系统防护、降低 TLS 校验、绕过沙箱或上传程序和日志。
- 下面的命令逐条执行。**每个外部命令都须立即检查 `$LASTEXITCODE`，非零就停止。** PowerShell 设 `$ErrorActionPreference = 'Stop'`。失败保留报错和现场，用新目录重试。勿执行自动升级、改锁文件、跳过测试或删除原有目录。

## 2　检查工具

使用 [Node.js](https://nodejs.org/) x64 标准安装（含 npm，Node ≥ 22.19.0，验证组合为 22.19.0 和 npm 10.9.3）、[CPython 3.13.7](https://www.python.org/downloads/release/python-3137/) Windows x64 标准版（含 pip 和 venv）、[Git for Windows](https://gitforwindows.org/) 和系统 Windows PowerShell。缺少工具时让本人确认来源和许可，安装在独立位置，保留原有版本。嵌入包仅供后续构建，不能代替这里的开发工具。

```powershell
$ErrorActionPreference = 'Stop'
Get-Command node.exe,npm.cmd,python.exe,git.exe,powershell.exe
node -p "process.version+' '+process.arch"
npm.cmd --version
python -I -B -c "import sys,venv,pip; print(sys.implementation.name, sys.version, sys.maxsize > 2**32)"
git --version
```

在解压后的源码根目录开始，以下变量仅对本次终端有效。将 `$work` 换成本次约定的、尚不存在的独立工作目录。不要把工作目录放在源码目录、实际安装位置或同步盘里。

```powershell
$src = (Get-Location).Path
$work = 'D:\PocketBuild-01'
$kit = Join-Path $work 'kit'
$prep = Join-Path $work 'npm-prep'
Set-Location -LiteralPath (Join-Path $src 'app')
```

## 3　在线备齐依赖，再在本地安装

**已经有本机自行准备并核验过的完整材料时**，将 `$kit` 改为其全新可写副本的绝对路径，直接到第 4 步。材料必须有下面的三个 ZIP、`wheels` 和 npm 的 `cache`。不要把这些材料放进公开仓库。

**首次联网时**，先在临时目录准备用于本次构建的缓存，原源码保持干净。锁文件里的 npm 地址是第三方镜像。本流程用 [npm 的主机替换选项](https://docs.npmjs.com/cli/v10/using-npm/config/#replace-registry-host)在当前进程指向 npm 官方源，仍按锁校验内容。用全新缓存，不继承私人源、访问令牌或自定义下载地址。若本机有额外的 npm、pip 或企业网络配置且不能确认实际来源，停止并报告，勿自行更改全局配置。

```powershell
New-Item -ItemType Directory -Path $work | Out-Null
New-Item -ItemType Directory -Path $kit,$prep | Out-Null
$env:NPM_CONFIG_USERCONFIG = Join-Path $work 'empty-user.npmrc'
$env:NPM_CONFIG_GLOBALCONFIG = Join-Path $work 'empty-global.npmrc'
$env:NPM_CONFIG_REGISTRY = 'https://registry.npmjs.org/'
$env:NPM_CONFIG_REPLACE_REGISTRY_HOST = 'always'
$env:PIP_CONFIG_FILE = 'NUL'
Copy-Item -LiteralPath '.\package.json','.\package-lock.json' -Destination $prep
Push-Location -LiteralPath $prep
npm.cmd ci --ignore-scripts --no-audit --no-fund --cache "$kit\cache" --loglevel=http
if ($LASTEXITCODE -ne 0) { throw 'npm 缓存准备失败' }
Pop-Location
python -I -B -X utf8 -m pip --isolated --disable-pip-version-check download --no-cache-dir --index-url https://pypi.org/simple --only-binary=:all: --require-hashes -r .\python\requirements.lock -d "$kit\wheels"
```

核对 npm 日志中的实际下载来源和包数（94 个安装项），`wheels` 目录应有 41 个匹配锁定哈希的原始 wheel。下面三个链接分别来自 Electron 官方发布、Python 官网和 TAS-FFMPEG 作者的发布页。**下载原 ZIP 到 `$kit` 根目录，不解压、不运行**。可以用浏览器，或用 `Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile (Join-Path $kit $name)` 逐一下载，`$url` 取对应链接，`$name` 取下表文件名。用 `Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $kit $name)` 逐个比对，任一不符即停止。

| 文件 | SHA-256 |
| --- | --- |
| [electron-v45.6.1-win32-x64.zip](https://github.com/electron/electron/releases/download/v45.6.1/electron-v45.6.1-win32-x64.zip) | `e7677a96d51a3c6f4eb6b3d9fc68600f50720e31b9d9ce2f5afab1bbe091348d` |
| [python-3.13.7-embeddable-amd64.zip](https://www.python.org/ftp/python/3.13.7/python-3.13.7-embeddable-amd64.zip) | `e201b2da753a88c1af29d87f9f48af4d64a0fc8522a204ae672bd2c382496701` |
| [tas-ffmpeg-9.0.2-win64.zip](https://github.com/NevermindNilas/TAS-FFMPEG/releases/download/v9.0.2-1/tas-ffmpeg-9.0.2-win64.zip) | `02c6b86f35b0988e3428169d80b3da54da1cea9e45f86ddb1518a33d86fd2651` |

## 4　安装、构建和验收

继续在本次源码的 `app` 目录执行。安装器需要尚未生成 `node_modules` 和 `python/runtime` 的新副本。使用本次独立缓存。全程只允许隔离测试模式，禁止接入用户的账号、真实数据或已运行的服务。

```powershell
$env:NPM_CONFIG_REGISTRY = 'https://registry.npmjs.org/'
$env:NPM_CONFIG_REPLACE_REGISTRY_HOST = 'always'
$env:POCKET_PORTABLE_KIT = (Resolve-Path -LiteralPath $kit).Path
python -I -B -X utf8 scripts/setup-windows.py --offline "$env:POCKET_PORTABLE_KIT"
if ($LASTEXITCODE -ne 0) { throw '安装失败' }
python -I -B -X utf8 scripts/setup-windows.py --check
if ($LASTEXITCODE -ne 0) { throw '环境检查失败' }
npm.cmd run pack -- --embedded
if ($LASTEXITCODE -ne 0) { throw '测试或打包失败' }
```

安装检查应出现 Electron 45.6.1 与项目转写环境已就绪、L0 通过。源码快照跳过 Git 钩子属于正常情况。未安装抖音 CLI 只影响自动同步。`pack` 自带全量测试，必须看到测试通过和本次输出的 `[PACK-READY]`。普通 `pack` 少了内置转写环境。`npm.cmd run dev` 和 `start` 使用模拟数据，不能用于日常联网验收。

把下面的 `$exe` 替换为此次 `[PACK-READY]` 输出的完整绝对路径。必须在本次 `[PACK-STAGING]` 指向的目录里，检查同层的 `stage-ready.json` 与内层程序对应。不要靠搜索旧文件或通配符选择程序。

```powershell
$exe = '本次完整路径\release\.staging-本次编号\收藏口袋-win32-x64\收藏口袋.exe'
npm.cmd run test:safety:window
if ($LASTEXITCODE -ne 0) { throw '安全窗口检查失败' }
npm.cmd run test:ui
if ($LASTEXITCODE -ne 0) { throw '界面检查失败' }
npm.cmd run test:staged -- "$exe"
if ($LASTEXITCODE -ne 0) { throw '候选程序检查失败' }
```

确认安全窗口、界面重开和候选程序的隔离检查均完成。若桌面会话受限，留在当前阶段，换到允许显示窗口的本地终端重试。不得把未执行的项目算通过。

## 5　放置程序，交给本人

1. 全部检查通过后，把本次内层的 `收藏口袋-win32-x64` 整个文件夹复制到约定的新位置。最终目录位于源码、临时工作区、`release` 和 `.staging-*` 之外，用户有写入权限。不要仅复制 EXE，不带入任何旧数据。逐文件比对相对路径、数量和 SHA-256，包含 `python`、`resources`、`licenses`。发现冲突就停止。
2. 按用户确认的位置新建 `收藏口袋.lnk`。目标是最终目录里的 `收藏口袋.exe`，工作目录是该 EXE 所在目录，图标取同一 EXE，参数为空。重新读取快捷方式核对，不覆盖原图标，不指向构建临时目录。只读核验，不双击。
3. 告知用户安装位置、测试结果和未测部分。**由本人决定何时首次启动。** 先说明[开机启动、扫码绑定、语音密钥和外部服务的影响](WINDOWS.md)。全新安装须在应用内扫码绑定后才能同步，手动处理作品仍可能调用已有的 CLI 登录。日常功能会用本机接口和个人数据，可能向语音或 AI 服务发送音频、文字和图片并产生费用。界面未填语音密钥时也可能使用已有环境变量。密钥仅由本人管理，不发给安装助手。
4. 请本人先新建一条纯文字任务，保持自动提炼要点未勾选，保存笔记后从托盘退出，重开核对原文。需要联网时，再按[使用教程](../使用教程.md)配置并用有权处理的视频核对逐字稿开头、中段、结尾，以及摘要要点。自动同步需另行安装并授权[抖音官方 CLI](https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md)。实际联网、付费服务和同步须单独验收。
5. 撤回时只处理本次新建的目录和快捷方式，先核对归属并取得本人同意。若已启动，先保存、关掉本版开机启动、从托盘正常退出并备份最新 `data`，核对笔记和图片。不要卸载共用软件，不把个人数据、构建产物或缓存放到 GitHub 上。
