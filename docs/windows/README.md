# Windows x64 便携版第三方声明

本次候选仅用于内部验证，尚未获准公开分发。收藏口袋自有代码采用 [MIT](../../LICENSE)，署名为 tuoqie。第三方代码和工具保留各自许可与版权。

| 随附内容 | 核对位置 |
| --- | --- |
| 应用使用的 npm 与 Python 包 | [按包名查找原文](../third-party/README.md) 与[逐项来源及 SHA-256](../third-party/NOTICE_INDEX.csv) |
| Electron 45.6.1 及 Chromium | 主程序旁的 LICENSE 和 LICENSES.chromium.html 保留原文 |
| CPython 3.13.7 Windows x64 | [精确嵌入包附带的许可](python/PYTHON-3.13.7-EMBEDDABLE-LICENSE.txt) 和 [原生库清单及修改说明](python/PYTHON-NATIVE-COMPONENTS-NOTICE.txt) |
| Python 扩展组件 | [原生扩展补充说明](python/NATIVE-WHEEL-SUPPLEMENT.txt)、[微软运行库](python/MICROSOFT-VC-RUNTIME-NOTICE.txt)、[Rust 许可索引](python/rust/README.md)、[Rust 组件核对范围](python/RUST-STATIC-DEPENDENCIES-STATUS.txt) |
| imageio-ffmpeg 0.8.2 | [包装层 BSD 许可](ffmpeg/imageio-ffmpeg-BSD-2-Clause.txt) |
| TAS-FFMPEG 9.0.2 Windows x64 | [产品级声明](ffmpeg/TAS-FFMPEG-9.0.2-NOTICE.md)、[上游许可说明](ffmpeg/tas/LICENSING.md)、[GPLv2 全文](ffmpeg/tas/ffmpeg/COPYING.GPLv2)、[版本锁](ffmpeg/tas/versions.lock)、[构建 manifest](ffmpeg/tas/manifest.json) 和 [构建配置](ffmpeg/tas/share/tas-ffmpeg/configure-command.txt) |

## 对外分发前
1. 对照[第三方源码与重建资料](SOURCES.md)核对三份附件及下载路径，保留播放库、Blink 和转写工具各自的说明。
2. 查看[Windows 工具链补充原文](ffmpeg/toolchain/README.md)。上游未附最终链接映射，尚未独立重编。Rust 索引保留实际证据等级。
3. 参见[微软组件和交付确认稿](MICROSOFT.md)及[Dawn 定制编译器](notices/dxc/README.md)。发布方须确认实际授权及适用条款，落实接收方同意。
4. 复查[声明清单](manifest.json)和[解析器双重来源说明](notices/parser/README.md)。不要公开测试数据、构建缓存或账号凭据。
