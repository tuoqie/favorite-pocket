# 收藏口袋

**把收藏的视频，变成待办。**

收藏了一条旅行摄影教程。到了周末，你还记得当时想拿它做什么吗？

收藏口袋常驻 Windows 桌面右侧。粘贴抖音作品分享链接，或同步抖音收藏，就能把视频收进待办。配置转写和 AI 总结后，可以先读要点，再展开逐字稿核对原话。

比如，在「我的记录」里写下「周末挑三张海边照片，洗出来送给爸妈」，洗好照片后勾选完成。以后就算忘了视频标题，在「已完成」里搜 **海边照片**，也能找回原链接、要点和自己的笔记。

*Favorite Pocket is a Windows desktop app that turns bookmarked Douyin videos into to-dos with AI summaries and searchable notes.*

[安装指南](docs/AI-INSTALL.md) · [两分钟试用](#两分钟试一遍) · [使用教程](使用教程.md) · [数据和服务](#数据和服务)

> **Windows x64 源码版** · 首次使用需在本机构建。纯文字待办无需登录或密钥。视频转写与 AI 总结需要相应服务，可能分别计费。

![收藏口袋的实际界面演示，从收下旅行摄影视频、阅读要点、写记录，到按主题、月份和笔记关键词找回任务](docs/demo.gif)

*演示使用虚构任务和预设的转写、总结结果。可[单独打开动图](docs/demo.gif)查看。*

## 先试哪一步

- **只想整理待办**　新建纯文字任务，写记录，标记完成。这个流程不需要抖音账号或 AI 密钥。
- **想从视频里提取要点**　可以粘贴具体作品的分享链接，也可以绑定抖音同步收藏。配置并确认有权使用的服务后，可查看逐字稿、一句总结和编号要点。图文、截图和本地文档也可以收进来。
- **想找回以前的内容**　按任务的实际分类或完成月份浏览。也可以直接搜标题、作者、摘要、要点和自己的记录。

## 在自己的电脑上安装

目前提供 **Windows x64 源码**。首次使用要在自己的电脑上下载依赖并构建。完成后从桌面快捷方式打开，自用版已包含转写环境。已有旧版的用户先保留原程序和数据，下面的步骤只适用于新安装。

1. 在仓库页面选 **Code → Download ZIP**，完整解压到新的本地文件夹，路径尽量短。
2. 让能操作本机文件和终端的 AI 打开解压后包含 `README.md` 的目录，把下面这段话发给它。也可以自己按[安装指南](docs/AI-INSTALL.md)操作。

> 请先读 README.md 和 docs/AI-INSTALL.md，按指南在我的 Windows 电脑上从这份源码构建带转写环境的收藏口袋自用版。先确认是全新安装，告诉我下载来源、空间需求、安装位置和系统影响。联网、安装系统工具或放置程序前先确认授权，登录、密钥和协议由我处理。保留已有程序、数据和设置，不改源码，不读取凭据，不上传文件，不降低安全设置。用隔离数据完成全量测试、窗口检查和候选程序重开验证。通过后再按约定位置放置程序并核对新快捷方式，不自动启动日常版。最后告诉我检查结果、首次启动的影响和撤回方法。

3. 打开前读[首次启动说明](docs/WINDOWS.md)。程序默认尝试设置开机启动。全新安装要在应用内扫码绑定，才会同步收藏。**语音转写和 AI 总结是两项服务**，可能分别计费。转写还可能使用系统已有的语音密钥。

## 两分钟试一遍

点「新建 → 纯文字」，输入“周末整理照片”，保持自动提炼要点未勾选，再点「创建并收入口袋」。在「我的记录」写下“海边照片只选三张”，保存记录后标记完成。进入「已完成」，搜索“海边照片”，打开卡片就能看到刚才的记录。

更多操作见[使用教程](使用教程.md)。需要接入本机工具时请读 [AGENT_API.md](AGENT_API.md)。

## 数据和服务

任务与笔记保存在本机。启用相应功能时，音频、文本或图片可能发给所选服务。即使还没配置总结模型，视频也可能先发起转写。请只处理有权使用且允许发送的内容。仅有订阅或看到登录入口，不代表服务商允许该接入方式或免收费用。

收藏同步使用用户自行安装和授权的抖音 CLI。视频和图文处理还可能访问作品分享页。这两条路径的权限不同，请先看[使用范围与限制](docs/WINDOWS.md)。本项目自有代码使用 [MIT 许可证](LICENSE)，[第三方许可与声明](THIRD_PARTY.md)单独保留。仓库不提供成品、个人数据或下载缓存。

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
