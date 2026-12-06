# 源码许可证适用范围

本仓库由项目权利人授权的原创代码、文档和配置，除下列例外外，自本次发布起采用根目录 [LICENSE](LICENSE) 中的 **Apache License 2.0**。此声明只覆盖项目自身有权授权的内容，不覆盖第三方依赖、外部服务、系统组件或整套安装包。

## 已有许可优先

- 已明确标注 `SPDX-License-Identifier: MIT` 的文件继续采用 MIT；对应文本为 [licenses/ORIGINAL-COMPONENTS-MIT.txt](licenses/ORIGINAL-COMPONENTS-MIT.txt)。修改这些文件时保留其标记，不将它们统一改标为 Apache-2.0。
- `native/rtc` 和 `native/desktop` 是独立仓库，分别遵循各自的根 `LICENSE`、文件标记和第三方声明，不继承主仓库的默认许可。
- `licenses/` 内的第三方许可证、源码归档以及上游声明保留原条款；其所在目录不会改变其许可。
- `packaging/windows/LICENSE-ViGEmClient.txt`、下载的 Agent/DLL/驱动、npm 包、Canvas 原生包与浏览器资源，均保留各自的声明。组件身份见 [THIRD_PARTY.md](THIRD_PARTY.md)。
- `patches/moonlight-web/` 是历史 GPL-3.0 修改，保留该目录的原许可证。它既不受 Apache-2.0 默认许可覆盖，也不进入默认源码发布包或候选安装包。
- 其他文件若带有第三方版权、单独许可证或 SPDX 标记，以对应的原始声明为准；没有项目授权的第三方内容不因本文件而获得新的许可。

`package.json` 的 `(Apache-2.0 AND MIT)` 描述主仓库原创源码中的并存许可，不是对依赖、子模块或最终二进制的统一许可。

## 发布的不同边界

`npm run source:archive` 导出主仓库 HEAD 和 gitlink 固定的组件提交，保留各自的许可材料，排除历史 Moonlight 补丁及旧视频下载/部署脚本，不打包 Git 历史、运行数据或已安装依赖。包内 `SOURCE-REVISIONS.json` 记录提交，`SOURCE-DISTRIBUTION.json` 记录排除规则。

源码包中的 `npm ci` 会获取完整上游依赖，不能据此把该安装目录当作经过裁剪的发行包。候选安装包仍由 `npm run build:commercial` 生成，并保留原有 `license-audit.json` 发布检查；源码许可的补充不会将 `releaseEligible` 改为 `true`。

完整 Git 历史仍含历史 GPL 补丁。排除归档文件不等于删除历史，也不改变那些提交的许可；历史核对记录见 [docs/source-release.md](docs/source-release.md)。

## 后续贡献

新增、未带其他许可的原创文件沿用 Apache-2.0；对已有 MIT 或第三方文件的修改保留其许可。引入外部内容时保留来源、版权及许可文本，不能仅套用根目录 LICENSE。
