# partial-json-parser 内嵌代码说明

本项目通过 @earendil-works/pi-ai 使用 @anthropic-ai/sdk 0.129.0。该 SDK 内嵌了 partial-json-parser 的 TypeScript 修改版。应用没有单独安装上游的解析器。保留 [SDK 内嵌来源说明](SDK-README.md)。

## 随附的许可原文

- 上游代码的 [MIT 原文](LICENSE.txt)，Copyright (c) 2017 indgov。
- SDK 及其修改的 [Anthropic 许可原文](../../../third-party/texts/8bf96984ff8bcfae7e48.txt)，Copyright 2023 Anthropic, PBC.
- 参考版本的 [package.json](package.json.txt) 标注 ISC。[ISC 条款参考](ISC-REFERENCE.txt)保留了该标识对应的标准权限与免责文字。标准文字独立标明来源，不冒充上游另发的协议。

## 版本和差异

[SDK 首次引入](https://github.com/anthropics/anthropic-sdk-typescript/commit/2c7cc70ca841bcb20f133d528fc8f1336e0a3a8c)未注明复制的确切版本。核对截至该日的[七份 npm 发布记录](https://registry.npmjs.org/partial-json-parser)后发现，1.0.3 至 1.2.2 的五份原始发布包均附上面同一份 MIT 文件。自 1.1.0 起，包元数据写 ISC，随包 MIT 全文继续保留。[上游提交](https://github.com/gov-ind/partial-json-parser/commit/df789e21faf4de078d9066e21fafd91abda64c41)也保留了该 LICENSE。

对比 [1.2.1 原包](https://registry.npmjs.org/partial-json-parser/-/partial-json-parser-1.2.1.tgz) 和 [1.2.2 原包](https://registry.npmjs.org/partial-json-parser/-/partial-json-parser-1.2.2.tgz)，两者的 partial-json-parser.js 及 LICENSE 分别逐字节相同。把初次引入时的 TypeScript 类型、模块包装、边界检查、错误消息和格式差异逐项列出后，核心代码能与这两版对应。SDK 后续还有改动。本次包中的 TypeScript 文件与 [SDK 0.129.0 标签](https://github.com/anthropics/anthropic-sdk-typescript/blob/sdk-v0.129.0/src/_vendor/partial-json-parser/parser.ts)相同。

本版按实际随附的 MIT 授权保留版权、许可和免责原文，同时明确披露 ISC 标识。没有将上游差异描述为已确认的笔误、双许可或确定的复制版本。
