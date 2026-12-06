# Canvas 原生依赖的源码归档

这些来自 crates.io 的原始归档随 Linux 版 `@napi-rs/canvas` 1.1.0 原生包分发。各归档的 SHA-256 与对应软件包 `sbom.cdx.json` 中 MPL-2.0 组件的哈希一致。

| Rust 包 | 版本 | SHA-256 | 上游源码 |
| --- | --- | --- | --- |
| cssparser | 0.38.0 | `11119743ad110e8c1bdccd930d7f5c30c99e5fc76a7b63ec9807e84eef0c5f59` | <https://static.crates.io/crates/cssparser/cssparser-0.38.0.crate> |
| cssparser-macros | 0.7.0 | `10a2a99df6e410a8ff4245aa2006499ea662245f967cc7c0a38c83ef8eb44dbf` | <https://static.crates.io/crates/cssparser-macros/cssparser-macros-0.7.0.crate> |
| dtoa-short | 0.3.5 | `cd1511a7b6a56299bd043a9c167a6d2bfb37bf84a6dfceaba651168adfb43c87` | <https://static.crates.io/crates/dtoa-short/dtoa-short-0.3.5.crate> |
| selectors | 0.41.0 | `8322aebea94a6cc288ff884e8a49bdbceef60206c400c6c46d22e62fc4fd91a6` | <https://static.crates.io/crates/selectors/selectors-0.41.0.crate> |

`selectors` 在归档内的 `Cargo.toml` 中声明使用 `MPL-2.0`，归档未单独附带许可证文件。完整条款见 [MPL-2.0 许可全文](../../MPL-2.0.txt)。其他归档均保留上游许可证文件。

审核脚本逐个比对归档与 SBOM 中的哈希，以确认候选包包含所列版本的源码。运行时二进制实际链接了哪些组件、上游原生构建使用了哪些输入，仍需按商业审核清单核实。
