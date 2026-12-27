# TAS-FFMPEG 9.0.2 Windows x64 声明

Windows 便携版使用 [TAS-FFMPEG v9.0.2-1](https://github.com/NevermindNilas/TAS-FFMPEG/releases/tag/v9.0.2-1) 的 `tas-ffmpeg-9.0.2-win64.zip`。

二进制 ZIP 的 SHA-256 为 `02c6b86f35b0988e3428169d80b3da54da1cea9e45f86ddb1518a33d86fd2651`。包内 manifest 标识 FFmpeg 9.0.2、提交 `946fcce07b6dcd0331c8cc609192aeff5e1924f8` 和 `GPL-2.0-or-later`。

收藏口袋没有重编或修改 TAS 二进制。便携包从上游 ZIP 选取 `ffmpeg.exe` 和七个配套 DLL，放在 `python/Scripts/ffmpeg-tas/`。应用把 `IMAGEIO_FFMPEG_EXE` 指向该独立进程。便携包不带 `ffprobe.exe`。

上游 `licenses/` 的完整内容按原字节保存在 [tas](tas/) 目录。上游根 manifest 和构建配置也保留在同一目录。imageio-ffmpeg 包装层的 BSD-2-Clause 原文另行保留。

完整对应源码资产名为 `tas-ffmpeg-9.0.2-corresponding-source.tar.xz`。SHA-256 为 `a444e6d26f8ab52ecc8e8831021e095410456703ef76eebe3221914cc28900f8`。直接下载地址为 [对应源码归档](https://github.com/NevermindNilas/TAS-FFMPEG/releases/download/v9.0.2-1/tas-ffmpeg-9.0.2-corresponding-source.tar.xz)。`TAS-FFMPEG-v9.0.2-1-source.zip` 内另附对应源码归档、`SHA256SUMS`、`ffmpeg-pin.lock` 及同版配置。构建所用原始 Windows ZIP 见上游发布页。另见[补充源码和 FreeType 通知](../SOURCES.md)。

上游源码归档的 README 列出按平台保存的配置命令，实际归档未含该单独文件。此处从同版 Windows ZIP 原样补入 [Windows x64 配置命令](tas/share/tas-ffmpeg/configure-command.txt) 和 [config.h](tas/share/tas-ffmpeg/config.h)，参数按命令行分词核对一致。另附[编译工具链许可材料](toolchain/README.md)。未对上游二进制进行独立复现构建。
