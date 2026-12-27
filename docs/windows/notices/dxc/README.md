# Google Dawn 定制版 DirectX Shader Compiler

Electron 45.6.1 随附的 dxcompiler.dll 标注为 DirectX Compiler - Google Dawn Custom Build。程序旁 LICENSES.chromium.html 的 Dawn 与 DirectX-Shader-Compiler 条目保留了对应许可，已和以下固定版本原文核对。另随附该版 DXC 的 [ThirdPartyNotices 原文](ThirdPartyNotices.txt)。

- [Chromium 156.0.8078.129 DEPS](https://chromium.googlesource.com/chromium/src/+/1a2e4e6fe632976b81792a677a258fff32de7c05/DEPS) 固定了 Dawn 版本。[Dawn 构建定义](https://dawn.googlesource.com/dawn/+/7b7e6ba30861edf1d646ec74f681661a74c659d1/third_party/directx-shader-compiler/BUILD.gn)生成共享库，[版本标识](https://dawn.googlesource.com/dawn/+/7b7e6ba30861edf1d646ec74f681661a74c659d1/third_party/directx-shader-compiler/build/version.inc)与文件描述相符。
- [Dawn 的 DEPS](https://dawn.googlesource.com/dawn/+/7b7e6ba30861edf1d646ec74f681661a74c659d1/DEPS)和源码子模块均固定到 `f869e9f3ec345874890bd724d6ecb518a8a522cb`。[README.chromium](https://dawn.googlesource.com/dawn/+/7b7e6ba30861edf1d646ec74f681661a74c659d1/third_party/directx-shader-compiler/README.chromium) 的 Revision 字段不同，版本核对使用前两者。Dawn 保存的 DXC LICENSE 与[该提交的原文](https://chromium.googlesource.com/external/github.com/microsoft/DirectXShaderCompiler/+/f869e9f3ec345874890bd724d6ecb518a8a522cb/LICENSE.TXT)逐字节相同。
- [第三方声明来源](https://chromium.googlesource.com/external/github.com/microsoft/DirectXShaderCompiler/+/f869e9f3ec345874890bd724d6ecb518a8a522cb/ThirdPartyNotices.txt)。保留相应版权、许可、免责和不背书条件。

这里记录上游锁定版本、文件标识及对应声明。未独立重编该 DLL，未以 Windows SDK 的同名预编译文件替换它。
