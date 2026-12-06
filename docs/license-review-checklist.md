# 商业分发审核清单

这份清单针对“业务代码可以闭源、核心运行链路避免 GPL/AGPL 义务”的候选分发包。它是发布门禁，不是“扫描没有出现 GPL 字符串”的证明。`npm run build:commercial` 会把同一份清单的机器证据写入候选目录 `license-audit.json`；当前候选仍为 `releaseEligible: false`。

状态含义：**已核对**表示有版本、文件哈希和许可证文本证据；**待补材料**表示尚未完成分发义务或人工判断；**阻断**表示当前不能把该项放进商业发布包。

## Windows x64 候选包审计快照（2026-12-05）

| 检查 | 结果 |
| --- | --- |
| 明确 GPL/AGPL 阻断 | 0 |
| 包与原生二进制策略检查 | 通过 |
| Canvas MPL 源码归档 | 4/4 按 SBOM SHA-256 校验通过 |
| MeshCentral 引用的浏览器许可证附件缺失 | 0 |
| 仍需人工复核 | 7 条，含 WinSW 和 Sudowin 二进制来源及许可证通知 |
| 商业候选 `releaseEligible` | `false` |

源码归档哈希通过只说明候选包带上了对应版本的源代码；它不等于已证明这些 SBOM 组件实际进入运行时，也不等于完成原生构建输入和全部通知核对。

| ID | 对象 / 当前版本 | 状态 | 已有证据 | 发布前动作 |
| --- | --- | --- | --- | --- |
| LIC-01 | MeshCentral 1.3.2 顶层 Apache-2.0 | 已核对 | 独立候选中的 `SHARED-DESKTOP-MODIFICATIONS.json`、`third-party-notices/`、隔离启动测试 | 构建后重新检查版本和修改报告没有被上游覆盖 |
| LIC-02 | MeshCentral 可选 GPL-3 `rdp/`、`public/mstsc/` 与 MPL-2 `public/novnc/` | 已核对 / 持续门禁 | 候选中已删除，视图引用已移除，测试会检查上游目录仍未被修改 | 每次升级运行隔离测试；禁止在候选目录执行 `npm ci` |
| LIC-03 | `@napi-rs/canvas` 1.1.0 原生包、Skia/字体/编解码器及 4 个 MPL-2.0 Rust 组件 | 待审核 | SBOM 与实际 `.node` SHA-256 匹配；4 个 MPL crate 源码归档已放入候选并由审计脚本逐个校验 SBOM 哈希；证据见 [`review-evidence-2026-12-04.json`](../licenses/review-evidence-2026-12-04.json) | 确认对应原生二进制实际构建输入和 MPL 修改情况；补齐 Skia、FreeType、ICU、JPEG、PNG、fontations 等完整 notices；查清 SBOM 中缺少许可证元数据的组件 |
| LIC-04 | MeshCentral `public/` 浏览器资源（约 78 个 JS、WASM、字体/图片、source map 等） | 待补材料 | 审计器建立文件路径、大小、SHA-256 清单；DOMPurify 3.4.5 已核到 Apache-2.0；xterm image bundle 哈希与上游 `@xterm/addon-image@0.9.0` 匹配，候选构建会补入其缺失的 MIT 附件 | 建立逐文件来源/版本/许可证映射；完成 xterm bundle 的嵌入 WASM 构建输入审查；决定是否发布 source map；保留 Apache/MIT/BSD/WTFPL/CC-BY/OFL 等相应文本和署名 |
| LIC-05 | 官方预编译 MeshAgent x64 | 待补材料 | 官方归档 SHA-384 固定；安装包只保留 Windows/Linux x64 | 取得同版本上游完整 notice/source 对照表，记录再分发范围、版本和哈希；不要把 Agent 二进制简单标成项目 MIT |
| LIC-06 | ViGEmClient DLL / ViGEmBus 1.22.0 | 待补材料 | DLL SHA-256 固定，ViGEmClient notice 已随 Windows 包；Bus 为单独安装项 | 核对 DLL 与源提交对应关系；明确 Bus 驱动再分发、签名和安装许可；在发布说明中区分可选驱动和业务代码 |
| LIC-07 | Windows native capture helper 与 MinGW/GCC 运行时 | 待补材料 | 源码标 MIT；实际编译器为 MinGW GCC 13.2；`licenses/GCC-MinGW-runtime.txt`、`MinGW-w64.txt` 已保留 | 锁定构建镜像和编译器版本；确认静态运行库符合 GCC Runtime Library Exception/MinGW 条件；随包提供准确的运行库 notices 和源码获取方式 |
| LIC-08 | H.264 系统 Media Foundation 编码 | 待补材料 | helper 调用 Windows 系统 API，未随包分发编码器 | 按销售地区、部署模式和是否提供硬件/软件编码核对专利/系统组件条款；将结论写入发布法律审查记录 |
| LIC-09 | 原创 WSS 中继、浏览器接收、X11 剪贴板 | 已核对 | 源文件 SPDX MIT；系统 `libX11` 动态链接 | 发布包保留源码版权和 MIT 文本；Wayland 仍需另行技术验收 |
| LIC-10 | 开发工作区的历史 Sunshine/Moonlight/xclip/GPL patch | 已隔离 / 不得打包 | 只留在开发回滚目录，commercial builder 不复制 | 持续检查 ZIP/容器/安装脚本不引用这些目录；线上旧部署与新商业包分开归档 |
| LIC-11 | 凭据、设备身份、证书私钥、`.env`、运行日志 | 已检查 | 构建过滤器与敏感文件排除检查通过 | 发布前对最终 ZIP 做递归文件名和内容扫描；重新生成测试包后仍要做一次 |

## 机器检查与人工检查的边界

机器审计会报告生产 npm 包、Canvas SBOM、SBOM 与本地 native 二进制哈希、MPL 源码归档与 SBOM 哈希、MeshCentral `public/` 文件库存，以及被引用但缺失的许可证附件。`packageAndNativePolicyChecksPassed: true` 只表示已检查项没有发现明确 GPL/AGPL 阻断；它不代表浏览器 bundle、系统编码器或预编译 Agent 已清权。源码归档哈希匹配也不证明归档中的组件实际进入对应原生二进制。只要 `releaseReviews` 非空，`releaseEligible` 就保持 `false`。

发布前至少保存以下材料，并让法务/发行负责人逐项签字：

1. 最终候选目录的 `license-audit.json`、`third-party-notices/` 和递归 SHA-256 清单。
2. Canvas 对应版本的 SBOM、原生二进制哈希、MPL covered source 或可获取源码地址，以及 Skia/字体/编解码器 notices。
3. MeshCentral 浏览器资产的来源、版本、许可证和署名表；不要因顶层 Apache-2.0 自动覆盖这些文件。
4. Windows helper 的构建环境、MinGW/GCC 运行库条款、ViGEm 组件条款和 H.264 分发结论。
5. 最终 ZIP、容器和安装器内没有开发依赖、历史 GPL 组件、私密配置或调试凭据。

## 可复现命令

```sh
PATH=.local/runtime:$PATH npm run check
PATH=.local/runtime:$PATH npm test
PATH=.local/runtime:$PATH npm run build:commercial
PATH=.local/runtime:$PATH npm run smoke:commercial
```

构建前在开发工作区更新锁文件和 notices；不要在 `.local/commercial-candidate/` 中安装依赖。候选成功启动只是运行回归，不是许可证审核完成。
