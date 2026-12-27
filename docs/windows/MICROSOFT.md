# 收藏口袋 Windows x64 · 微软组件及适用条件

Copyright (c) 2026 tuoqie

本版用于内部验证。下列说明分别识别 Windows 组件的来源、发布方应核实的分发依据和接收方的条款。只有相关的微软可分发代码受相应微软条款约束。收藏口袋自有代码采用 [MIT](../../LICENSE)。Python、Dawn、FFmpeg 及其他第三方作品保留其各自许可，包括相应许可授予的修改、分发、替换、重链接和为调试修改而进行逆向工程的权利。

## 文件从哪里来

| 成品相对路径 | 本版依据 |
| --- | --- |
| `python/Scripts/vcruntime140.dll` 和 `python/Scripts/vcruntime140_1.dll` | CPython 3.13.7 官方 Windows x64 嵌入包原件，14.42.34438.0。逐字节核对过微软同版 x64 运行库中的对应文件。保留 [Python 许可和 Windows 附加条件](python/PYTHON-3.13.7-EMBEDDABLE-LICENSE.txt)及[来源说明](python/MICROSOFT-VC-RUNTIME-NOTICE.txt)。 |
| `d3dcompiler_47.dll` | 来自 Electron 45.6.1，内容与 [Microsoft.Windows.SDK.CPP 10.0.28000.2270](https://www.nuget.org/packages/Microsoft.Windows.SDK.CPP/10.0.28000.2270) 内 `c/Redist/D3D/x64` 的同名 DLL 一致。适用传统 Windows 桌面应用的条目。 |
| `dxcompiler.dll` | 文件描述为 DirectX Compiler - Google Dawn Custom Build。Dawn 从源码编译此库，与上项 SDK 目录的同名 DLL 字节不同。参见[定制编译器声明](notices/dxc/README.md)及程序旁的 LICENSES.chromium.html。 |

文件指纹见[版本和 SHA-256](notices/windows-files.sha256)。Python 附加条件还涉及链接进解释器及相关二进制的微软代码。此表只列本次单独核对的四份文件，不能据此判定所有原生扩展的最终链接内容。

## 发布方核对

1. **Visual C++ 运行库**。参阅 [Visual Studio Community 2022 第 1、4 节](https://visualstudio.microsoft.com/license-terms/vs2022-ga-community/)、[VS 2022 分发清单](https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution) 和[分发指南](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files?view=msvc-170)。个人开发自己的应用可以核查个人许可路径。取得有效许可、版本匹配、实际来源和条款适用性需由发布方确认。[Runtime 的使用许可](https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/)单独不能授权把运行库打包分发。本版仍使用 CPython 随附的文件，散列相同不能证明发布者取得了分发许可。
2. **Windows SDK**。参阅 [SDK 包指向的协议原件](https://aka.ms/WinSDKLicenseURL)、[第 2(a) 节在线版](https://learn.microsoft.com/en-us/legal/windows-sdk/license)及[分发清单](https://learn.microsoft.com/en-us/legal/windows-sdk/redist)。须核实有效 SDK 许可、传统 Windows 桌面应用范围、文件原样保留、有效版权声明和分发方承担的赔偿与抗辩等责任。此清单中的 D3D 目录条目不适用于通用 Windows 应用。
3. **交付条件**。应用应提供自己的实质主要功能，并按适用条款要求分销商和外部最终用户同意保护相关微软代码的条件。不可仅凭目录中存在许可文件推定接收方已同意。微软上述条款未指定必须使用某一类下载页、弹窗、账号或记录系统。

## 接收方确认文本草案

供交付方在核实适用依据后使用。交付方应标明应用版本、包的 SHA-256 和适用条款版本，向接收方提供完整文本。选择或保存本稿不会产生许可，也不会自动同意。

- [ ] 同意。我已阅读本次交付所列适用条款，并同意按其中的适用条件保护所含微软可分发代码。我会保留版权、商标和专利通知，不暗示微软背书，不将这些代码用于恶意、欺骗或违法程序。仅在获得相应分发许可时，我才会按其允许的方式随具备实质功能的适用 Windows 应用原样分发相关组件，并要求后续分销商及外部最终用户同意至少同等保护的条件。其他权利及限制依适用协议和法律确定。
- [ ] 不同意。请勿向我交付含上述微软代码的 Windows 成品。

实际交付可采用逐份确认等方式。项目选择在确认前暂不交付成品。源码及其他独立分发的开源材料的权利不以接受本稿为条件。本稿未代替发布人或接收人接受协议。
