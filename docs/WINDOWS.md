# 收藏口袋 Windows 自用版

Copyright (c) 2026 tuoqie

项目提供源码。还没有程序时，请从源码根目录的 `README.md` 开始，按 `docs/AI-INSTALL.md` 在本机安装。本页也随本机构建的程序保存为“使用说明.md”。请勿将程序、下载缓存、个人配置或数据作为项目发布附件。

## 第一次打开前

- 本机自用版会在程序旁创建 `data`，启用本机接口，默认尝试设置 Windows 开机启动。自动同步与自动总结默认开启。全新安装要先在设置里点「扫码绑定抖音账号」，已有 CLI 登录也需要完成这一步。已有绑定的版本启动后可能自动同步，默认每 30 分钟检查一次。
- 新目录仍可能共用当前 Windows 账户的 CLI 登录、单实例和开机启动设置。已有旧版时先安排备份和升级，不要同时启动两个日常版本。
- 确认后由本人双击新快捷方式，或打开安装目录里的 **收藏口袋.exe**。保留同级的 python、resources、licenses 等目录。可在托盘菜单取消「开机自动静默常驻」，在设置中调整「抖音收藏自动同步」。
- 只想试写笔记时，新建纯文字任务，确认未勾选「用内部 AI 自动提炼结构化要点」。先不要绑定账号或导入媒体。

## 使用范围与限制

- **收藏同步**需要另装并授权 [抖音官方 CLI](https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md)。请先读 [CLI 使用说明](https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html)。手动提交作品也可能调用本机已有的 CLI 授权查询文稿。
- **作品解析**在没有可用文稿或图片时还可能自动访问分享页、下载视频音轨或图片。CLI 的授权不能证明这一步也获许可。请遵守[抖音用户协议](https://www.douyin.com/draft/douyin_agreement/douyin_agreement_user.html?id=6773906068725565448)，无法确认权限时请勿启用涉及该路径的同步和自动处理，可改用有权使用的文本。
- **模型接入**请使用服务商明确允许的方式，例如本人有权使用的兼容接口。订阅权益、地区和费用以服务商为准。不要通过本应用使用 Claude.ai 消费者订阅登录，详见 [Anthropic 的认证规则](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)。

## 使用转写

1. 在设置的「视频语音转文字密钥」中填入本人的硅基流动 API Key。**界面未填密钥时也可能发起转写**。程序依次尝试环境变量 `SILICONFLOW_API_KEY`、`DASHSCOPE_API_KEY`。前者对应硅基流动，后者对应阿里云百炼。两者都存在时优先使用前者。
2. 总结模型需要另行配置。即使总结尚不可用，音频也可能先发送给语音服务。总结会把文本和所需图片发给选定的模型服务。两项可能分别收费。密钥仅由本人填写，不发给安装助手。
3. 可以用一条允许处理的视频核对逐字稿的开头、中段和结尾，再核对摘要。自用版已包含 Python 和 FFmpeg。音视频临时文件在数据目录旁的 `runtime/asr-temp`，程序在转写结束后尝试清理。所在磁盘除了音频所需空间，还需要预留至少 2 GB。转写的文字与已保存的笔记会保留。

## 换版本和备份

先保存工作并等待转写结束。若准备停用，先关闭本版开机启动，再通过托盘正常退出。保留整个旧版和最新数据的独立备份，核对笔记和图片，不要用旧数据覆盖新记录。移除快捷方式不会删除数据。系统保护的凭据在另一台电脑上可能需要重新输入。

## 许可

构建后，项目 MIT 原文在 `licenses/LICENSE`，第三方说明在 `licenses/THIRD_PARTY.md` 和 `licenses/docs/windows/README.md`。程序旁的 LICENSE 属于 Electron，LICENSES.chromium.html 收录 Chromium 组件声明。若考虑向他人分发成品，需另行核对组件的分发条件和对应源码，见 `licenses/docs/windows/MICROSOFT.md` 和 `licenses/docs/windows/SOURCES.md`。本项目的源码包不含这些成品和配套源码压缩包。
