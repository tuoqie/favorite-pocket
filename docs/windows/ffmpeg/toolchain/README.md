# Windows 构建工具链许可补充

[TAS 的 Windows 构建作业](https://github.com/NevermindNilas/TAS-FFMPEG/actions/runs/51050245351/job/157620743722)对应[构建提交](https://github.com/NevermindNilas/TAS-FFMPEG/commit/ea69e257ac0cb15bf6e7502cc010d3597497de14)。作业记录的 MSYS2 软件包包括 GCC、libgcc、libstdc++ 16.2.0-7 和 MinGW-w64 winpthreads、CRT、headers 14.0.0.r777.g38da246f8-2。

Windows 链接参数包含 libwinpthread.a、-static-libgcc 和 -static-libstdc++。此处保留对应上游版本的 winpthreads、MinGW-w64 运行库通知、GCC GPLv3 与 GCC Runtime Library Exception 3.1 原文。上游来源和文件散列见 [upstream-sources.tsv](upstream-sources.tsv) 与 [SHA256SUMS.tsv](SHA256SUMS.tsv)。文件与所列 Git 对象逐一核对。

未取得最终链接映射，也没有逐个核对构建时使用的 MSYS2 软件包内副本，无法确认每个二进制实际带入的静态对象。收录相关原文供分发审查。
