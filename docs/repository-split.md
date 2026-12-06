# 仓库拆分

- [TurnPair](https://github.com/wangshiben/turnpair)：浏览器工作台和网关。
- [turnpair-native](https://github.com/wangshiben/turnpair-native)：采集、输入和剪贴板的原生工具，挂在主库的 native/desktop。
- [turnpair-media-rtc](https://github.com/wangshiben/turnpair-media-rtc)：可选 Go 媒体中继，挂在 native/rtc。

克隆主库时使用 git clone --recurse-submodules。已有检出可使用 git submodule update --init --recursive。主库锁定两个子模块的提交，变更子模块时要连同主库指针与测试结果一起提交。
