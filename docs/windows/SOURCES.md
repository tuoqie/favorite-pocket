# 第三方源码与重建资料

以下为 Windows x64 候选 **离线附件名**。项目尚未对外发布。分发成品时应在同一位置提供相应源码，保留版本、校验清单、许可和修改说明，确保接收者可以取得源码。外部页面用来核对来源。

## 视频转写

`python/Scripts/ffmpeg-tas/ffmpeg.exe` 和七个 DLL 来自 [TAS-FFMPEG v9.0.2-1](https://github.com/NevermindNilas/TAS-FFMPEG/releases/tag/v9.0.2-1)，作为独立进程使用，按 GPL-2.0-or-later 提供。见 [GPLv2](ffmpeg/tas/ffmpeg/COPYING.GPLv2) 和[上游分发说明](ffmpeg/tas/LICENSING.md)。

`TAS-FFMPEG-v9.0.2-1-source.zip` 包含原始对应源码、锁文件、原始校验清单和 Windows x64 配置。上游的 Windows 二进制 ZIP 可从同版页面取得，用于构建。另见 [TAS 说明](ffmpeg/TAS-FFMPEG-9.0.2-NOTICE.md)。FreeType 的 BDF、PCF、哈希表与 zlib 文件附带独立通知，详见[补充原文目录](notices/freetype/)。

## 播放用的独立动态库

程序旁的 `ffmpeg.dll` 随 [Electron v45.6.1](https://github.com/electron/electron/tree/v45.6.1) 提供，未替换。参阅 [LGPL 2.1](playback/COPYING.LGPLv2.1) 与 [FFmpeg 的许可说明](playback/LICENSE.md)，程序旁的 LICENSES.chromium.html 同时保留上游声明。应用不限制替换为兼容库及调试修改。

`Chromium-FFmpeg-Electron-45.6.1-source.zip` 包含 [Chromium 固定提交](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/9db86ce5b5b454dfc96c435f9f0723012980c37f/) 的原始文件、[Electron 的五份补丁及顺序](https://github.com/electron/electron/tree/v45.6.1/patches/ffmpeg)、已应用补丁的源码和构建参数。对已打补丁的源码不要再次应用补丁。完整框架构建需结合下一份附件和 DEPS 获取的依赖。测试替换时关闭测试副本，将兼容的同架构 DLL 置于该副本的可执行文件旁，保留原文件供恢复。

## 桌面框架

`Electron-45.6.1-Chromium-156.0.8078.129-sources.zip` 含 Electron 原始源码归档、构建脚本和补丁，另附 [Chromium 156.0.8078.129](https://chromium.googlesource.com/chromium/src/+/1a2e4e6fe632976b81792a677a258fff32de7c05/) 的选定目录。附件内的 `SOURCE-INDEX.json` 可按组件路径定位源码、下载地址、Git 目录标识和 SHA-256。Chromium 改编版本和外部仓库的锁定版本分别保留。

| 组件 | 在 Chromium 树中的位置与核对依据 |
| --- | --- |
| Blink / WebKit | `third_party/blink` 下的 common、public、renderer、tools、顶层声明，含 LGPL 文件。配套 Electron 补丁见 `patches/chromium/.patches`。须随框架重建，无法靠替换播放库完成。 |
| Hunspell、ISimpleDOM、Mozilla 安全管理和网址解析 | `third_party/hunspell`、`third_party/isimpledom`、`net/third_party/mozilla_security_manager`、`url/third_party/mozilla`。保留 MPL 1.1 等目录原文及 Chromium 修改。 |
| Windows 证书、NSPR、Eigen | `net/third_party/mozilla_win`、`base/third_party/nspr`、`third_party/eigen3` 及外部 `src`。见各目录 MPL 2.0 声明。 |
| Symphonia 及相关解码库 | `third_party/rust/symphonia*` 的构建和版本说明，`third_party/rust/chromium_crates_io/vendor/symphonia*` 的对应源码，MPL 2.0。 |
| 其他补充 | `third_party` 下的 axe-core、grpc、liblouis 及其外部 src、hunspell_dictionaries、hyphenation-patterns。保留原项目适用的各项声明。 |

上述收录范围包含备查材料。随附清单跨多个操作系统，仅凭其出现某个名称无法确定该模块在此 Windows 包实际启用。完整构建请遵循 [Electron 同版构建文档](https://github.com/electron/electron/blob/v45.6.1/docs/development/build-instructions-gn.md) 和附件 README，使用同版 DEPS 同步其余依赖。当前未复编官方产物，未验证 Blink 修改后重链接或完整 Windows 链接清单。使用前还须核对提供方式及完整性。

## 图标和 SDK 内嵌代码

- 界面内联图标按可能涉及的来源保留 [Lucide 0.468.0 原文](notices/icons/Lucide-LICENSE.txt) 与 [Feather v4.29.2 原文](notices/icons/Feather-LICENSE.txt)。上游对照见 [Lucide](https://github.com/lucide-icons/lucide/blob/0.468.0/LICENSE) 与 [Feather](https://github.com/feathericons/feather/blob/v4.29.2/LICENSE)。这些是核对版本，不能据此推定每个图形的创作过程。
- @anthropic-ai/sdk 0.129.0 内嵌并修改 partial-json-parser。两份匹配的候选原始发行包均附相同 MIT 许可，包元数据写 ISC。见[版权、许可原文和版本依据](notices/parser/README.md)。

## 其他材料

[Python 扩展许可索引](python/rust/README.md)区分包内路径、源码锁和版本范围证据。详见[核对范围](python/RUST-STATIC-DEPENDENCIES-STATUS.txt)。微软部分另见[交付前确认稿](MICROSOFT.md)。各组件的许可范围独立，收藏口袋自有代码沿用 MIT。
