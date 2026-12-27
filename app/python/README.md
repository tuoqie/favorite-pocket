# 项目 Python 转写环境

`requirements.lock` 是 Windows CPython 3.13.7 的精确离线依赖锁，只包含当前转写脚本实际使用的 `requests`、`imageio-ffmpeg`、`dashscope` 及其运行依赖。CPython 版本只由安装器检查，运行程序不再另写一份版本或锁散列常量。系统 Python 和系统 PATH 不需要修改。

从项目 `app` 目录安装源码运行环境时，使用已准备的离线 wheel 目录和全新的工作目录。

```powershell
python -I -B -X utf8 scripts/install-python-runtime.py --wheels "离线 wheel 目录" --work "全新的临时工作目录"
```

默认安装到 `app/python/runtime`。安装器拒绝覆盖已有目录，并把实际使用的锁复制到环境根目录。安装完成后，程序实时计算该锁的散列并与安装标记核对，再优先选择该解释器。没有项目环境时仍沿用旧版的 `python` PATH 入口，不附加 `-I`，也不屏蔽原有的用户级依赖。

普通打包模式可使用 `收藏口袋.exe` 同级的 `python` 目录，其中必须同时包含 `Scripts/python.exe`、`requirements.lock` 和安装器生成的 `pocket-python-runtime.json`。显式设置 `POCKET_PYTHON_EXE` 时也只能指向满足这一契约的 `Scripts/python.exe`。

这里生成的是 Windows `venv`，不是可跨电脑搬运的独立 Python 发行版。它依赖创建它的基础 CPython，不能把实验室里的 `runtime` 直接复制到另一台电脑作为正式交付。正式安装应在目标电脑的最终目录重新创建并验证。若要随程序真正免安装分发，需要另行采用可再分发的嵌入式 Python，并重新完成许可、打包和目标机验收。

回退时停止指定 `POCKET_PYTHON_EXE`，并移走项目 Python 目录即可恢复旧版 PATH 选择。不要卸载或降级系统 Python 包。

## Windows 便携版构建

上述安装器用于开发和原位安装。便携版使用独立的 CPython 3.13.7 x64 嵌入包、锁定的 Windows wheels 和 TAS-FFMPEG 9.0.2 Windows ZIP。它优先使用包内解释器和 `python/Scripts/ffmpeg-tas/ffmpeg.exe`。应用通过 `IMAGEIO_FFMPEG_EXE` 指向这个文件。组件损坏时应重新解压整包。不要将开发用的 venv、用户配置、真实账号或数据文件放进发行物。

在 Windows x64 上先按[项目说明](../../README.md)建立开发环境。准备一个全新的离线材料目录。根目录放[官方嵌入包 python-3.13.7-embeddable-amd64.zip](https://www.python.org/ftp/python/3.13.7/python-3.13.7-embeddable-amd64.zip)和 `tas-ffmpeg-9.0.2-win64.zip`。名为 `wheels` 的子目录只放 requirements.lock 对应的 41 个原始文件。开发 wheel 和锁定清单保持不变。构建器会核对嵌入包、TAS ZIP 和每个 wheel 的 SHA-256，并以 `docs/windows/ffmpeg/tas/manifest.json` 作为 TAS 文件的散列依据。

构建器从已安装的 imageio-ffmpeg wheel 中仅移除旧 FFmpeg 可执行文件和对应 RECORD 行，再把 TAS 的 `ffmpeg.exe` 与七个配套 DLL 放入 `python/Scripts/ffmpeg-tas/`。便携包不带 `ffprobe.exe`。依赖或版权材料发生变化时，先重做来源核查、更新许可原文及 `docs/windows/manifest.json`，再开始打包。

在 app 目录的 PowerShell 中执行下列命令。请把第一行改成实际的材料目录。

```powershell
$env:POCKET_PORTABLE_KIT = (Resolve-Path -LiteralPath '.\portable-kit').Path
npm.cmd run pack -- --embedded
```

只对本次命令输出的全新候选程序执行 `npm.cmd run test:staged -- "本次候选程序完整路径"`。另跑窗口和界面验证。验收通过后，只压缩候选目录里的 收藏口袋-win32-x64 文件夹，排除外层构建记录。解压到新目录再核对文件、转写、重开和回退。分发前按[成品材料说明](../../docs/windows/README.md)复核许可和对应源码。TAS 对应源码附件含上游归档、`SHA256SUMS`、`ffmpeg-pin.lock` 和同版 Windows 构建配置。构建输入的原 Windows ZIP 请从[对应发布页](https://github.com/NevermindNilas/TAS-FFMPEG/releases/tag/v9.0.2-1)取得。普通 `npm.cmd run pack` 仍然生成不含转写运行环境的旧布局。
