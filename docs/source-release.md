# 源码发布与安装包

主库自研代码默认 Apache-2.0，部分文件继续使用原有 MIT；两个子仓库使用 MIT。以各仓库的 LICENSE、LICENSE_SCOPE.md（如有）及文件声明为准，第三方代码保留自己的许可。

在包含两个已初始化子模块的 Git 检出中运行 npm run source:archive。该命令按主库 HEAD 和固定的子模块提交归档，不读取工作树未提交改动，也不包含 Git 历史或 node_modules。GitHub 自动生成的主库 ZIP 不包含子模块内容，请使用递归克隆或项目单独打包的源码归档。

npm run build:commercial 是安装候选构建，不等于批准分发。对照 [许可复核清单](license-review-checklist.md) 和实际产物检查第三方声明、对应源码与手工核验项。RTC 自身提供 go run ./cmd/release 以生成带说明的指定平台候选。
