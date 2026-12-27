# Windows 扩展中的 Rust 组件

[逐项来源和许可原文索引](INDEX.csv)覆盖 139 个不同的组件版本。每行记录一份上游文件，按最后两列可定位本目录中的原文字节和 SHA-256。相同内容只存一份。索引中的原文包括许可证、版权和作者说明。

## 怎样理解索引

同一个组件版本可以有多种依据。请按列判断，以下数字不可相加。

| 列 | 数量 | 含义 |
| --- | ---: | --- |
| wheel_path_evidence | 39 | 随包扩展的二进制中可以读到该版本的源码路径。列内列出发现路径的扩展名。 |
| source_lock_only_or_also | 126 | cryptography 和 pydantic-core 的源码锁文件指定的 crates.io 版本，包含可能只用于构建或其他平台的条目。 |
| compatible_range_only_or_also | 6 | tiktoken 发布当天之前或当时已有的 regex 和 rustc-hash 匹配版本。此列只提供候选材料，不能判断实际选用哪个版本。 |

[tiktoken 0.14.0](https://github.com/openai/tiktoken/blob/0.14.0/Cargo.toml) 没有随源码归档提供 Cargo.lock。其余三个直接依赖 pyo3、fancy-regex、bstr 在成品中可见版本路径。未把 Cargo.toml 中的版本范围当成锁定结果。

[成品扩展与源码归档的对应关系](../RUST-STATIC-DEPENDENCIES-STATUS.txt)列出了输入版本。若 original_member 为网址，原文取自对应源码提交。wit-bindgen-rt 0.39.0 的下载包没有独立许可原文，使用其 .cargo_vcs_info.json 记录的[上游提交](https://github.com/bytecodealliance/wit-bindgen/tree/f2393e6e98fa5f9236cac580db8a3fc9de6a4b70)中的三个许可文件。r-efi 的 AUTHORS 内含许可条款。多重许可表达式以原包为准。

## 标准库

[Rust 项目声明](std/COPYRIGHT.txt)、[MIT 原文](std/LICENSE-MIT.txt)与[Apache 原文](std/LICENSE-APACHE.txt)在三个扩展里可以识别的 Rust 源码提交上逐字节相同。各提交与扩展散列见[对应表](std/INDEX.csv)。

## 核对范围

此处保留可核对的上游说明，并单列可能用到的材料。源码路径、锁文件和版本范围均无法单独证明某个扩展最终链接了哪些代码。仍需用对应 Windows 成品的完整构建记录或上游声明交叉核对。此索引不改变任何上游许可条件。


## 标准库发行说明原文

[Rust 官方发行包来源和散列](std/releases.json)记录了已取得的标准库组件声明。以下文件保留原始 HTML 字节，以纯文本形式提供。它们覆盖相应工具链的标准库，无法反推各扩展实际使用的全部组件。

- [Rust 1.100.0](std/1.100.0.html.txt)
- [Rust 1.100.1](std/1.100.1.html.txt)
- [Rust 1.97.1](std/1.97.1.html.txt)
