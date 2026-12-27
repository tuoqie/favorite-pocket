# 收藏口袋

收藏口袋是一款 Windows 桌面待办工具，可以整理抖音收藏、写笔记、查看视频逐字稿和 AI 摘要。项目提供源码和安装说明。下载的源码 ZIP 里没有可直接双击的成品。

## 想在自己电脑上用

在 Windows x64 上把源码完整解压到新目录。用能操作本机文件和终端的 AI 打开这个目录，把下面这段话发给它。首次安装需要联网下载组件、在本机构建并检查。普通聊天网页只能告诉你步骤。

> 请先读本目录 README.md 和 docs/AI-INSTALL.md，按说明在我的 Windows 电脑上从这份源码安装收藏口袋，生成自带转写环境的本机自用版。先告诉我下载来源、安装位置和会改变什么。遇到已有安装、需要联网或安装系统工具、同意协议等事项，先让我确认。保留已有程序、数据和设置，不改源码，不碰密钥，不替我登录，不上传文件。用隔离数据完成检查，全部通过后再按我确认的位置放置程序和新快捷方式。不要自动启动日常版。最后告诉我测试结果、打开方式、首次启动的影响和如何撤回。

第一次打开前请看[日常使用说明](docs/WINDOWS.md)。默认会尝试设置开机启动、同步抖音收藏并自动总结。已登录抖音工具的电脑可能直接同步。转写和总结需要本人配置服务，可能产生费用。已经安装过收藏口袋的用户，请先保留原版及数据，勿把这份说明当作升级步骤。

也可以手动按[安装指南](docs/AI-INSTALL.md)操作。安装后见[使用教程](使用教程.md)，本机接口见 [AGENT_API.md](AGENT_API.md)。本项目自有代码采用 [MIT 许可证](LICENSE)，第三方组件保留各自的[许可和声明](THIRD_PARTY.md)。本地生成的程序和下载缓存不随源码提供。

## 仅开发或预览界面

以下步骤面向开发者。`npm.cmd run dev` 打开开发隔离版，只能验证模拟流程。需要日常使用请走上面的安装指南。

### 准备 Windows x64 环境

- 安装 [Node.js](https://nodejs.org/) x64，使用包含 npm 的标准安装。依赖锁要求 Node.js 22.19.0 或更高版本。
- 安装 [CPython 3.13.7](https://www.python.org/downloads/release/python-3137/) x64（含 pip 和 venv）和 [Git for Windows](https://gitforwindows.org/)。重新打开 Windows PowerShell，确认 `node --version`、`python --version` 和 `git --version` 可用。完整测试也会调用 Git。
- 需要自动同步收藏时按[抖音开放 CLI 官方安装指南](https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md)单独安装，用 `douyin-open-cli --version` 确认。支持默认安装目录、PATH，或将 `DOUYIN_OPEN_CLI_BIN` 设为可执行文件的绝对路径。源码安装器只检查文件，不会登录或读取收藏。

### 第一次安装开发环境

在新的源码目录打开 PowerShell，确认文件来源可信。Git 克隆首次安装前请先查看 `app/scripts/pre-commit`。它会在本仓库提交前对暂存快照运行测试。确认后运行以下命令。

```powershell
Set-Location -LiteralPath .\app
python -I -B -X utf8 scripts/setup-windows.py --install --install-hook
```

仅在普通克隆缺少钩子时补装，不覆盖现有钩子，不修改 Git 配置。没有 `.git` 的源码快照会跳过此项。若已有不同内容的钩子、使用自定义 `core.hooksPath`，或使用缺少钩子的 Git worktree，检查会停止。请保留原有设置，改在独立源码快照中验证。

联网安装会按锁文件安装 npm 依赖（当前锁使用 npmmirror），显式获取 Electron 并下载校验过的 Python wheel，再用原安装器创建项目独立环境。请勿搬用其他电脑的 venv。若需使用 Electron 镜像，可先设置本次终端的 `ELECTRON_MIRROR`。

离线安装时将 `--install` 换成 `--offline "离线材料目录"`。该目录需包含 `cache\`（匹配锁文件的 npm 缓存，须可写）、与 Electron 锁定版本相符的 `electron-v版本号-win32-x64.zip` 和 `wheels\`（对应 `python/requirements.lock` 的 Windows x64 wheel）。安装器先校验压缩包再解压。缺少材料请补齐后在新的源码目录重试。已有 `node_modules` 或 `python/runtime` 时，安装会停止，不会自动清理。

### 检查和启动开发隔离版

仍在 `app` 目录执行。首行仅复查环境和静态规则。

```powershell
python -I -B -X utf8 scripts/setup-windows.py --check
npm.cmd test
npm.cmd run dev
```

看到“开发隔离版”后，可新建一条示例任务，写笔记并保存，退出重开后核对。隔离版使用独立目录和模拟授权，不会用日常账号同步、联网转写或调用真实模型。完整自动化测试不含桌面窗口检查，关闭隔离版后可另跑 `npm.cmd run test:safety:window` 和 `npm.cmd run test:ui`。

`npm.cmd run pack` 会先跑完整测试，再在项目的 `release/.staging-*` 下生成独立候选程序。用 `npm.cmd run test:staged -- "本次候选程序的完整路径"` 验证该程序。开发环境里的 Python 不会随包搬运，参见 [Python 运行环境说明](app/python/README.md)。候选程序测试通过不代表完成正式切换。

## 数据保护

只分享经过检查的源码。不要公开真实数据、密钥、接口票据、同步记录、备份或测试日志。正式版调用外部语音或 AI 服务前请先核对授权和费用。系统加密保护长期凭据，不能防止同一 Windows 账户下的程序读取你的数据。切换电脑前保留原环境和备份。
