# 收藏口袋 Windows 自用版

Copyright (c) 2026 tuoqie

项目提供源码。还没有程序时，请从源码根目录的 `README.md` 开始，按 `docs/AI-INSTALL.md` 在本机安装。本页也随本机构建的程序保存为“使用说明.md”。请勿将程序、下载缓存、个人配置或数据作为项目发布附件。

## 第一次打开前

- 本机自用版会在程序旁创建 `data`，启用本机接口，默认尝试设置 Windows 开机启动、自动同步和自动总结。已登录抖音 CLI 时，启动几秒后就可能同步收藏，之后默认每 30 分钟检查一次。若不希望使用现有授权，请先不要打开。使用独立的 Windows 账户可以隔开日常登录。
- 已有旧版时，新目录仍可能共用当前账户的登录、单实例和开机启动设置。先另行安排升级和备份。不要同时启动两个日常版本。
- 确认上述行为可以接受后，由本人双击新快捷方式，或打开最终安装目录里的 **收藏口袋.exe**。保留同级的 python、resources 和 licenses 等目录。可在托盘菜单取消「开机自动静默常驻」，在设置中调整「抖音收藏自动同步」。请在启用服务前了解哪些内容会发给 AI。

## 使用转写

1. 打开设置，在「视频语音转文字密钥」中填入本人的硅基流动 API Key。需要 AI 总结时，另行配置对应的模型和授权。
2. 先用一条有权处理、可发给服务商的视频检查。音频会发给语音服务，文字和图片可能发给 AI 服务，服务商可能计费。核对逐字稿和摘要。自用版构建成功后已包含 Python 和 FFmpeg，若提示损坏，保留数据并在新目录重新构建。
3. 自动同步抖音收藏需要另行安装并授权官方 douyin-open-cli，参见[官方安装指南](https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md)。

## 换版本和备份

先保存工作并等待转写结束。若准备停用，先关闭本版开机启动，再通过托盘正常退出。保留整个旧版和最新数据的独立备份，核对笔记和图片，不要用旧数据覆盖新记录。移除快捷方式不会删除数据。系统保护的凭据在另一台电脑上可能需要重新输入。

## 许可

构建后，项目 MIT 原文在 `licenses/LICENSE`，第三方说明在 `licenses/THIRD_PARTY.md` 和 `licenses/docs/windows/README.md`。程序旁的 LICENSE 属于 Electron，LICENSES.chromium.html 收录 Chromium 组件声明。若考虑向他人分发成品，需另行核对组件的分发条件和对应源码，见 `licenses/docs/windows/MICROSOFT.md` 和 `licenses/docs/windows/SOURCES.md`。本项目的源码包不含这些成品和配套源码压缩包。
