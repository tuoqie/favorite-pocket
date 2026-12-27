# 收藏口袋使用的第三方组件

收藏口袋自有代码按 [MIT 许可证](LICENSE) 提供，版权署名为 tuoqie。第三方作品保留各自的版权与许可条款。Windows 便携版另附[随包声明](docs/windows/README.md)。

## 查找许可证

- [第三方源码、框架补丁、FreeType、Lucide、Feather 和 SDK 内嵌解析器说明](docs/windows/SOURCES.md)
- [Windows 微软组件和确认稿](docs/windows/MICROSOFT.md)、[Dawn 定制版 DXC](docs/windows/notices/dxc/README.md)、[SDK 内嵌解析器](docs/windows/notices/parser/README.md)

- [按组件名称查看许可证、版权和 NOTICE 原文](docs/third-party/README.md)
- [核对每份原文的来源、文件名和 SHA-256](docs/third-party/NOTICE_INDEX.csv)
- [npm 锁定清单](docs/THIRD_PARTY_NODE.csv) 覆盖 94 个安装路径，共 93 个不同的包名与版本组合。
- [Python 锁定清单](docs/THIRD_PARTY_PYTHON.csv) 覆盖 41 个 Windows wheel。复合许可表达式中的 AND 和 OR 均按原声明保留。

| 直接依赖 | 版本 | 包声明 | 用途 |
| --- | --- | --- | --- |
| @earendil-works/pi-ai | 1.8.0 | MIT | AI 服务接入 |
| electron | 45.6.1 | MIT | 桌面运行环境 |
| requests | 2.32.5 | Apache-2.0 | 转写流程中的网络请求 |
| imageio-ffmpeg | 0.8.2 | BSD-2-Clause | 定位和调用 FFmpeg |
| dashscope | 2.1.5 | Apache 2.0 | 语音识别服务接入 |

## 部分包的原文来源

以下 8 个 npm 包在对应安装目录的顶层没有独立许可文件。清单中的顶层文件列保留实际情况，补充材料按来源单独标记。

- pi-ai、pi-schema、pi-telemetry 1.8.0 均声明 MIT。三者采用 [Pi v1.8.0 对应提交的根许可证](https://github.com/earendil-works/pi/blob/867444aa64f64a5dd69efe74a620530fa5fd37ea/LICENSE)。pi-schema 随包提供的 TypeBox 声明单列。
- AWS SDK 的 [credential-provider-http](https://github.com/aws/aws-sdk-js-v3/blob/5552519426067d5442ee21774cabb44679a9b947/packages-internal/credential-provider-http/package.json)、[credential-provider-login](https://github.com/aws/aws-sdk-js-v3/blob/5552519426067d5442ee21774cabb44679a9b947/packages-internal/credential-provider-login/package.json) 和 [nested-clients](https://github.com/aws/aws-sdk-js-v3/blob/5552519426067d5442ee21774cabb44679a9b947/packages-internal/nested-clients/package.json) 采用 [AWS SDK v3.1185.0 发布提交的根许可证](https://github.com/aws/aws-sdk-js-v3/blob/5552519426067d5442ee21774cabb44679a9b947/LICENSE)。该提交中三个包的名称、各自版本和 Apache-2.0 声明与锁定包一致。npm 未提供 gitHead，安装包身份另按锁文件中的完整性值校验。
- data-uri-to-buffer 4.0.1 收录[该版本 README 的完整 MIT 段落](https://github.com/TooTallNate/node-data-uri-to-buffer/blob/85cd8c854aefbf1bb636789d80364cfac8ea1583/README.md#license)。
- proxy-agent-negotiate 1.1.0 原包声明 MIT，原文来自[维护者后来合入的修正](https://github.com/TooTallNate/proxy-agents/pull/570)。补发时该包仍是 1.1.0。从[发布提交到补发提交](https://github.com/TooTallNate/proxy-agents/compare/b7e5f7ccce1a3ac5b339cc4c587974e8989cbc16...1428e2994ed1b8344290732a1a22b088dae7169b)的差异看，该包目录仅增加 LICENSE。

另保留子目录内的许可与版权文件。jws 的独立许可证和 README 许可段落记载的年份有差异，两者均收录。regex 随包声明列出 Apache-2.0 AND CNRI-Python，另附 [SPDX 收录的 CNRI-Python 文本](https://github.com/spdx/license-list-data/blob/v3.27.0/text/CNRI-Python.txt)供对照。

## 公开源码与分发成品

从源码开发时需要安装依赖。Windows 便携版自带 Python 转写环境。三个 GitHub Actions 按源码工作流固定的提交另列，未计入应用依赖。

- Windows 桌面程序随附 Electron 的 LICENSE 和 LICENSES.chromium.html，项目 MIT 原文在便携包的 licenses/LICENSE。
- Windows 便携版保留 imageio-ffmpeg 0.8.2 的 BSD-2-Clause 包装层，删除 wheel 内原有的 FFmpeg 可执行文件及对应 RECORD 行，改用独立的 [TAS-FFMPEG 9.0.2](docs/windows/ffmpeg/TAS-FFMPEG-9.0.2-NOTICE.md)。便携包只放 `ffmpeg.exe` 和七个配套 DLL，不放 `ffprobe.exe`。该成品声明 GPL-2.0-or-later。上游许可原文和构建身份材料按原目录收录。同版转写源码和配置已在隔离附件中备齐。当前尚未公开发布，也不承诺这些材料已经构成独立重编说明或法律完备审查。
- 可选的 douyin-open-cli 由用户另行安装，本目录未锁定或捆绑其版本。另行分发它或系统工具前需核实实际版本和再分发条件。远程服务、账号、模型和媒体内容也各有使用条款。
