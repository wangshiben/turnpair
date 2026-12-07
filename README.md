# TurnPair：人与 AI 共享同一个远程桌面

TurnPair 是一个自托管的远程桌面工作台。你可以在浏览器里操作真实桌面，也可以让 AI 通过截图和动作 API 接手同一会话，不用为模型另开一个桌面。网关统一管理控制权与输入队列；关闭观看页面后，已启动的模型任务仍可继续。

- **不依赖 Windows RDP 服务**：通过 MeshAgent 接入 Windows 和 Linux，Windows 家庭版也可以作为目标设备。
- **两种模型接入方式**：从工作台启动兼容 OpenAI Responses API 的模型，或通过工具接口从外部接入。
- **可选 Windows 原生视频**：通过系统 API 采集并编码 H.264，可使用 RTC 中继，也可通过 WSS 传输。

## 架构与功能

还支持手柄与振动转发、剪贴板及文件传输。

```mermaid
flowchart TB
    B["浏览器工作台<br/>画面、输入、模型面板、文件与手柄"]

    subgraph G["TurnPair：Node.js 网关"]
        API["HTTP / WebSocket 入口<br/>身份认证与路由"]
        S["会话、控制权与输入队列<br/>DesktopSession / MeshDesktop"]
        AI["模型任务执行器<br/>OpenAIComputerAgent"]
        V["原生媒体桥接<br/>NativeVideoBridge"]
        RPC["远端任务与辅助功能<br/>AgentRPC / Sharing / Gamepad"]

        API <--> S
        API --> AI
        API --> V
        API --> RPC
        AI -->|"截图与动作"| S
        V -->|"启动采集组件"| RPC
    end

    MC["MeshCentral<br/>设备管理、控制通道、桌面与文件中继"]
    P["模型提供商<br/>Responses API / SSE"]
    CP["本地加密检查点<br/>目标、动作结果、待确认动作"]
    RTC["turnpair-media-rtc<br/>Go / Pion 子进程"]

    subgraph W["被控设备"]
        A["MeshAgent<br/>桌面采集与系统输入"]
        N["turnpair-native 采集进程<br/>DXGI/GDI → H.264<br/>WASAPI → PCM"]
        H["手柄与剪贴板辅助组件"]
        A -->|"启动"| N
        A -->|"启动或调用"| H
    end

    B <-->|"HTTPS / WS / WSS"| API
    S <-->|"KVM 桌面与输入"| MC
    RPC <-->|"控制命令 / 文件隧道"| MC
    MC <--> A

    AI <-->|"请求 / 流式响应"| P
    AI <--> CP

    N -->|"生产端 WSS：SDM1 媒体包"| V
    V -->|"观看端 WSS"| B
    V -->|"进程管道"| RTC
    RTC -->|"WebRTC DataChannel / UDP"| B
```

复用 MeshCentral 1.3.2 和官方 MeshAgent，不依赖 Windows RDP 服务，因此 Windows 家庭版可以作为目标设备。可在工作台保存模型配置并启动任务，也可通过模型工具接口与 Python 示例接入外部调用方。

仓库包含源码、测试、构建脚本和运维文档，不包含 `.env`、`.local/`、访问令牌、证书私钥、运行数据、日志或已配置设备凭据的安装包。默认视频后端现为自研 Windows H.264/WSS 候选实现。

商业发布前请逐项查看 [审核清单](docs/license-review-checklist.md)；当前候选仍有原生 Canvas、MeshCentral 浏览器资源、预编译 Agent 和 Windows 运行库材料待补。

### 获取源码

需要 Git 和 Node.js 22+。在 GitHub 上克隆主仓库时保留子模块：

```sh
git clone --recurse-submodules https://github.com/wangshiben/turnpair.git
cd turnpair
npm ci
```

安装后继续阅读下方的配置和启动步骤。需要 Linux 或 Windows 原生工具时，按各子仓库的构建说明安装对应工具链。

## 仓库结构

主仓库保留网页、Node 网关、模型和部署整合。原生组件以固定版本的 Git submodule 引入：

- `native/desktop` → `wangshiben/turnpair-native`：Windows 采集/帧率检测、Windows/Linux 手柄、X11 剪贴板及构建测试。
- `native/rtc` → `wangshiben/turnpair-media-rtc`：Pion WebRTC UDP 中继及许可证材料。

子模块已固定到与主仓库对应的版本。已有工作区可运行 `git submodule update --init --recursive`。详见 [仓库拆分说明](docs/repository-split.md)。

源码发布包使用 `npm run source:archive`，包含主仓库及固定版本组件源码，排除历史补丁和旧视频下载/部署脚本；普通 `git archive` 不包含子模块内容。命令导出已提交版本，不会包含尚未提交的修改。

## 源码许可与发布

主仓库原创内容默认采用 [Apache-2.0](LICENSE)，已有 MIT 文件保持原许可，具体例外与子模块边界见 [LICENSE_SCOPE.md](LICENSE_SCOPE.md)。第三方内容保留各自条款，根 LICENSE 不代表整个安装包的许可。

源码归档、RTC 二进制声明和历史补丁的处理见 [源码发布说明](docs/source-release.md)。源码许可不替代安装包发布前的检查。

## 启动

需要 **Node.js 22+**、npm。日常运行不需要 Docker、Chromium 或 GPU。Docker 仅用于可选的真实 Linux 端到端测试。

```bash
git submodule update --init --recursive
npm ci
npm run setup
npm start
```

- 工作台：<http://127.0.0.1:3000>，使用 `.env` 中的 `APP_TOKEN` 登录。
- 设备管理：登录工作台后点击「设备管理」，沿用当前入口的 `/management/` 路径，使用 `.env` 中的 `MESH_USERNAME` / `MESH_PASSWORD` 登录。管理入口需 HTTPS；原生 MeshCentral 服务仍使用配置的独立端口。
- 初始化生成随机凭据、私有 CA 和持久化目录 `.local/`；凭据和运行数据均已排除在 Git 之外。
- 管理页面的证书由本地 CA 签发。浏览器可导入 `.local/meshcentral-data/root-cert-public.crt`；网关通过这份 CA 校验证书，不关闭 TLS 校验。
- `npm run setup` 可重复执行；已有账号不会被重置。修改 MeshCentral 配置或再次运行 setup 前，请先停止 `npm start`。

Linux 上需要常驻运行时，用 Node.js 22+、root 在本项目目录执行 `npm run service:install`（先停止手动运行的 `npm start`）。它将当前 Node 运行时保存在 `.local/runtime/`，安装并启用 `turnpair.service`，进程异常退出后自动恢复。之后用 `systemctl restart turnpair` 重启，通过 `journalctl -u turnpair -f -o cat` 看实时日志。日志字段与故障排查见 [docs/operations.md](docs/operations.md)。

升级已有网关时，先备份运行数据。若要读取旧版本的模型任务检查点，在新进程的环境中设置 `TURNPAIR_PREVIOUS_CHECKPOINT_DOMAIN`，值取原版本 `src/model-checkpoints.mjs` 中派生密钥时使用的域字符串，不包含末尾的 NUL。保留原应用令牌和数据目录；新写入的检查点只使用 TurnPair 的新域。全新安装不用设置此项。

网页登录默认有效 12 小时，登录记录保存在 `.local/login-sessions.json`，网关重启后仍可使用。文件只保存 Cookie 的 HMAC 哈希；退出登录和修改 `APP_TOKEN` 会使对应登录失效。网页会在网络恢复后重新连接设备。网关重启后，原操作员可以在同一设备上继续上次模型任务。

其他电脑要访问服务时，**首次 setup 前**设置被控端能够访问的服务器域名或 IPv4 地址，例如：

```bash
MESH_PUBLIC_HOST=desktop.example.test npm run setup
```

生成的 Agent 会连接这个地址的 8443 端口。网关默认只监听 `127.0.0.1`；需要远程访问工作台时，在 `.env` 设置 `HOST=0.0.0.0`，并配置下面的 HTTPS。不要把其他电脑的 `localhost` 当作服务器地址。已有部署变更域名时，还需要同步修改 `.env` 的 `MESH_URL` 和 `.local/meshcentral-data/config.json` 的 `settings.cert`，重启并重新下载 Agent 配置。


## 接入设备

1. 登录 MeshCentral，建立一个 Agent 类型的设备组。
2. 在组内选择“添加代理”，下载 **Windows 64-bit** 安装包或 **Linux x86-64** 安装命令。
3. Windows 为了访问提权窗口和 UAC，需经管理员授权安装为服务。普通便携进程不作为 UAC 的验收路径。
4. Linux 需要已登录的图形桌面。先以 GNOME X11 验证；Wayland 另行验收。
5. 回到工作台刷新设备，选择在线设备连接。

### Windows x64 测试包

可在当前服务上生成已经配置好地址的原生被控端（构建主机需安装 `zip` 命令）：

```bash
npm run build:windows -- --server-url https://desktop.example.test:8443/ --web-url http://desktop.example.test:3000/
```

脚本创建或复用“Windows 测试”设备组，核验上游 SHA384，再用 MeshCentral 官方打包逻辑将组、WSS 地址和服务器公钥指纹嵌入 Windows x64 EXE。原生 Agent 使用官方缓存构建，未重新编译 C/C++ 源码。发布文件写入 `.local/releases/`，默认供当前工作目录运行的网关下载；自定义输出目录时要同步设置网关 `RELEASE_DIRECTORY`。原始缓存和产物均未增加 Authenticode 签名。

重启网关后，操作员登录工作台，点击「下载 Windows x64 被控端」。完整解压 ZIP，在 Windows 10/11 x64 上运行 `install.cmd` 并确认管理员授权，回到网页刷新设备即可连接。包内提供 `check-connection.cmd` 检查服务及 TCP 连接，`uninstall.cmd` 删除本测试 Agent；服务名为 `SharedDesktopAgent`，随 Windows 自动启动，Windows 无需 Node.js、Python 或 RDP Host。首次安装时需要本机管理员授权。

浏览器通过 HTTP 3000 或 HTTPS 3443 访问工作台，Windows Agent 主动通过 8443 端口的 WSS 连接服务，服务器地址必须能从 Windows 访问。设备安装包绑定生成时指定的服务地址；地址变更后需重新打包。该包不包含操作员/模型令牌、管理密码、服务器私钥或预生成的设备身份数据库。查看、点击提权应用与 UAC 需安装服务后在真实 Windows 上验收；Windows 已支持原生双端图案检测，现有 Agent 无需重装。

下载接口仅允许操作员 Cookie 或 `APP_TOKEN`，模型令牌不能下载：

- `GET /api/downloads/windows-x64.zip`：含安装、卸载、连接检查、中文说明、来源和校验信息的测试包。
- `GET /api/downloads/windows-x64.exe`：内嵌配置的独立原生 Agent，可在 Windows 以管理员身份打开其安装界面。
- `GET /api/downloads/windows-x64.sha256`：EXE 和 ZIP 的 SHA256。

接入**运行本项目的这台 Ubuntu 主机**（Linux x86-64、已登录 GNOME X11）：保持服务运行，以 root 执行一次：

```bash
npm run enroll:local
```

然后重启 `npm start`（常驻部署用 `systemctl restart turnpair`），在工作台刷新设备。脚本复用官方缓存 Agent，创建“本机桌面”设备组，配置与身份保存在 `.local/local-desktop/`。Agent 随项目启停，后续启动无需重复注册；注册脚本不安装独立的 Agent 系统服务。启用本机 Agent 后，项目需要以 root 运行，以访问已登录用户的图形会话。要取消自动接入，先停止服务，再移走 `.local/local-desktop/`。

GNOME 需要可用的显示输出。如果没有连接显示器，可以在现有 GNOME/X11 会话中启用虚拟输出。本机 AMDGPU 已验证以下 `.env` 配置：

```dotenv
LOCAL_VIRTUAL_DISPLAY=1
VIRTUAL_DRM_CONNECTOR=card0-HDMI-A-1
VIRTUAL_XRANDR_OUTPUT=HDMI-A-0
```

`npm run display:virtual` 立即启用，之后 `npm start` 会在启动本机 Agent 前恢复 1280×720、60 Hz 输出。DRM 与 XRandR 的编号可能不同，脚本会核对 `CONNECTOR_ID`，避免操作错误的接口。其他主机需按 `xrandr --prop` 和 `/sys/class/drm/` 调整名称；驱动必须支持强制连接。脚本自动发现唯一的 GNOME/X11 会话，也可用 `VIRTUAL_X11_DISPLAY`、`VIRTUAL_XAUTHORITY` 指定会话。

此方式使用当前 GPU 和已登录桌面，不增加 X Server、桌面会话或内核模块；虚拟输出保持至主动关闭或主机重启。取消时先设置 `LOCAL_VIRTUAL_DISPLAY=0`，再执行 `npm run display:virtual -- --disable` 恢复连接器自动检测。它不会自动登录桌面，尚未覆盖 GNOME Wayland 和所有显卡驱动。

初始化只缓存 Windows x64 与 Linux x64 的两个 Agent，并关闭上游全架构自动下载。缓存来自官方 npm `meshcentral@1.2.5` 归档，与当前上游 `legacy-1.2.6` 清单中的大小、SHA384 **完全一致**；以流式方式提取，不落盘整份历史包。被控端升级需重新核对上游版本和清单。

启动时上游可能提示其他架构 Agent 缺失，这是本版只缓存两种架构的预期结果。如果缓存丢失，可运行 `npm run agents` 恢复。

## 人与模型的操作流程

- 建立会话后默认由人控制。点击画面即可用鼠标、键盘操作；也可以通过“发送文字”提交 Unicode 输入。
- 点击“交给模型”后，网页保持观看，模型可截图、发送动作。
- 点击“我来接管”，服务端立即更换控制权代数 `generation`、释放按住的键和鼠标，并中断旧代数下的拖拽与输入。
- 模型收到 `409 control_changed` 必须停止当前计划，等待人重新交回。不得自动换用新代数继续旧计划。
- 人控制时观看连接断开，会释放按键，重连后需再次接管。模型控制时观看连接断开，模型继续运行。
- “结束会话”会关闭网关到设备的桌面连接；关闭浏览器本身不会结束模型控制的会话。
- 桌面右上角的「全屏」可放大远程画面，保留工具栏和操作提示；点击「退出全屏」或按 Esc 恢复。浏览器不支持原生全屏时，画面会铺满当前网页。结束会话或退出登录时自动退出全屏。

同一个设备在网关中只有一个共享会话。这里的互斥只覆盖本网关的输入；从 MeshCentral 管理页面、其他远控软件或物理键鼠直接操作设备，不经过这套控制权检查。

## 剪贴板与文件传输

连接设备并持有人工控制权后，桌面下方会显示「文字剪贴板」和「文件传输」。现有 Windows Agent 无需重装。

- **双向文字剪贴板**：勾选「双向自动同步」，授权浏览器剪贴板权限。页面在前台时约每 1.2 秒检测变化；首次连接保留两端已有内容，之后同步新复制的文字。两端同时变化时优先发送本机文字。已启用时，画面内 Ctrl+V 会先同步本机剪贴板，再向远端发送粘贴键。
- 自动同步使用 HTTPS；需要浏览器信任本站证书并允许剪贴板读写。HTTP 或未授权时，可在文本框手动「发送到远端」「读取远端」，通过「复制到本机」或选中文字按 Ctrl+C 复制。仅支持文字，最大 **32 KiB UTF-8**，不支持 NUL、图片或剪贴板内的文件对象。
- **文件拖入上传**：将一个或多个文件拖到桌面画面或「文件传输」区域，也可点「选择文件」。页面显示上传进度、取消按钮和最终保存结果；上传不模拟向远端应用窗口投放文件，保存到下面的接收目录。暂不支持拖入目录。
- Windows 接收目录：`%PUBLIC%\Downloads\SharedDesktop`；Linux：当前图形桌面用户的 `~/Downloads/SharedDesktop`。页面显示实际路径。Linux 创建的文件归该用户所有。同名文件自动加序号，保留原文件。
- 点击「刷新目录」列出已完成文件，通过「下载」保存到本机。网页不能直接将远端资源管理器中的文件拖出到本地系统。文件名限制为跨平台安全名称，最长 180 字节；不接受路径、隐藏文件、Windows 保留名称等。
- 默认单文件上传上限 **1 GiB**，可在 `.env` 通过 `MAX_FILE_BYTES` 调整；浏览器上传队列最多 100 个文件。文件分块通过独立 Agent 文件通道转发，网关不缓存整份文件或落盘中转；大文件仍会共享主机带宽，可能影响画面流畅度。
- 交给模型、失去控制权、退出登录或断线会停止自动同步并取消传输。未完成上传用隐藏临时文件保存；取消时清理，网关意外退出后 Agent 存活时通过 90 秒租约回收。Agent 本身重启导致租约丢失时，可能需要手动清理接收目录里的 `.sd-*.part`。

Windows 使用系统剪贴板。Linux GNOME X11 改用本项目的 MIT 原生工具，已移除运行时对 xclip 的调用。在被控 Linux 上准备 C 编译器和 libX11 开发包（Ubuntu / Debian：`sudo apt install build-essential libx11-dev`），以 root 执行 `npm run clipboard:install`，安装至 `/usr/local/libexec/shared-desktop-clipboard`。读取时短暂启动工具，写入后由一个 X11 选择所有者进程保持文字，直到剪贴板被替换。GNOME Wayland 尚未验收。

这些接口目前只允许持有控制权的人使用，需 Cookie 或 `APP_TOKEN`，并携带当前 `generation`：

| 接口 | 用途 |
| --- | --- |
| `GET /api/sessions/:id/clipboard?generation=N` | 读取远端文字，返回 `{text}` |
| `PUT /api/sessions/:id/clipboard?generation=N` | 写入远端文字，JSON `{text}` |
| `GET /api/sessions/:id/files?generation=N` | 接收目录、文件列表和上传大小限制 |
| `PUT /api/sessions/:id/files/:filename?generation=N` | 上传原始文件字节，必须提供 `Content-Length`；名称需 URL 编码 |
| `GET /api/sessions/:id/files/:filename?generation=N` | 流式下载该接收目录中的文件 |

剪贴板正文通过独立数据消息发送，不注入到控制台命令或网关日志；返回内容仅路由给请求方。网关的文件请求日志隐藏文件名，记录方向、字节数和结果；MeshCentral 自身仍会审计文件操作路径。页面的网络指标统计观看 WebSocket，不含独立的 HTTP 文件上传 / 下载流量。

## 内置模型操作

工作台可直接配置提供商名称、Responses API 基础地址、模型名称和 API Key，并输入桌面任务。网关向基础地址追加 `/responses`，以 `stream: true` 调用 OpenAI Responses API；工具使用 Responses 格式的 `computer` 函数调用。基础地址默认为 `https://api.openai.com/v1`，也可填写遵循相同 Responses API 协议的服务。

配置保存在服务端独立状态文件（默认 `.local/model-config.json`，文件权限为 `0600`），不写入 `.env` 或浏览器存储；页面只保留提供商、模型和地址，API Key 提交后会清空输入框，但服务端会继续使用已保存的 Key。登出、登录过期或网关重启不会清除配置，下一次登录会自动带出已保存的模型；点击「清除配置」才会删除它。服务地址保持一致时，API Key 可以留空。更换地址需要填写对应密钥。热应用新配置会中止进行中的模型请求，并用新配置重试当前轮次。启动任务会自动把桌面控制权交给模型；人工接管或停止任务会中断模型并收回控制权。

提供商断线、限流、临时不可用或流式响应中断时，任务保留已执行的动作并退避重试。退避从 1 秒递增到 5 分钟，同时遵循更长的 Retry-After。等待期间可以停止或人工接管。恢复后重新观察桌面，同一任务内重复的工具调用 ID 不会再次执行。

网关在动作发出前和取得结果后分别写入检查点。检查点与模型配置文件同目录，位于 `model-checkpoints/`，使用从 `APP_TOKEN` 派生的密钥加密。每台设备保留一项未结束任务的目标、近期进度及工具参数和结果。网关重启或桌面中断后，使用原登录身份重新连接同一设备并选择「继续上次任务」。如果中断发生在动作发出和结果写入之间，先检查桌面并选择「已生效」或「未生效」。继续任务时使用原任务 ID 和新截图。正常完成、停止或人工接管会清除该任务的检查点，在同一设备上启动新任务会替换上次记录。

每轮保留最近两张截图，每 12 个动作压缩一次较早的记录，遇到上下文超限时使用原始目标、动作记录和最近截图重试一次。每项任务最多执行 48 个工具动作。模型须明确报告可观察的完成结果或需要人工处理的障碍。完成依据由模型判断。

| 接口 | 用途 |
| --- | --- |
| `GET /api/model/config` | 查询当前登录用户的脱敏配置状态 |
| `PUT /api/model/config` | 持久保存并热应用 `{ "provider", "model", "baseUrl", "apiKey" }`；同一服务地址下 `apiKey` 可留空 |
| `DELETE /api/model/config` | 清除服务端保存的模型配置 |
| `GET /api/sessions/:id/model` | 查询最近模型任务状态 |
| `POST /api/sessions/:id/model` | 新任务传 `generation` 和 `prompt`，继续任务传 `generation` 和状态中返回的 `recovery.runId`（字段名 `resumeRunId`）。有待确认动作时另传 `pendingOutcome`，值为 `applied` 或 `not_applied`。 |
| `DELETE /api/sessions/:id/model` | 停止任务并交还人工控制权 |

任务事件经同一桌面 WebSocket 实时推送。Responses API 的函数调用和流事件格式详见 [Function calling](https://platform.openai.com/docs/guides/function-calling?api-mode=responses) 与 [Streaming API responses](https://platform.openai.com/docs/guides/streaming-responses)。

## 模型接口

模型使用独立的 `MODEL_TOKEN`，放在 `Authorization: Bearer …` 请求头；它可以观察、执行当前已授权的动作，但不能给自己授权或结束会话。人使用 `APP_TOKEN` 或网页登录 cookie。

| 接口 | 用途 |
| --- | --- |
| `GET /api/devices` | 设备与在线状态 |
| `POST /api/sessions` | `{ "nodeId": "node//完整设备ID" }`，建立或返回同一个共享会话 |
| `GET /api/sessions` | 当前会话列表 |
| `GET /api/sessions/:id` | 当前控制权、代数、分辨率与状态 |
| `GET /api/sessions/:id/screenshot?format=png` | 当前桌面 PNG；也支持 `jpeg` |
| `POST /api/sessions/:id/actions` | `{ "generation": 2, "action": {…} }` |
| `POST /api/sessions/:id/control` | 人切换控制权：`{ "generation": 2, "owner": "human" 或 "model" }` |
| `DELETE /api/sessions/:id` | 人结束会话 |
| `WS /api/sessions/:id/stream` | JSON 状态 + 首帧 JPEG + Mesh 图片块/尺寸/复制命令；也接受携带代数的 JSON 动作 |
| `GET /api/metrics` | 网关自身的内存、累计 CPU、会话及发送字节数 |
| `GET /api/sessions/:id/frame-probe` | 双端帧率测试的可用性、桌面生成速率和状态 |
| `POST /api/sessions/:id/frame-probe` | 人控制且已连接时开启 15 秒双端测试，仅操作员可调用 |
| `DELETE /api/sessions/:id/frame-probe` | 操作员提前关闭测试图案 |

截图响应包含 `X-Control-Generation`、`X-Desktop-Revision`、`X-Desktop-Updated-At`。画面是最近收到并还原的桌面缓存；不表示等待目标应用完成操作。需要等待界面变化时，轮询截图/版本并自行设置超时。

动作示例，坐标使用截图的原始像素：

```json
{"type":"click","x":500,"y":300,"button":"left","count":1}
{"type":"type","text":"你好，桌面"}
{"type":"drag","x":100,"y":100,"toX":500,"toY":400,"duration":600}
{"type":"scroll","x":500,"y":400,"deltaY":360}
{"type":"key","keys":["CTRL","A"]}
```

还支持 `move`、`mouse_down`、`mouse_up`、`key_down`、`key_up`、`release`、`ctrl_alt_delete`。`deltaY` 为滚轮单位，正值向下，120 通常为一格。`type` 走 MeshAgent Unicode 键盘事件，其实际可用性取决于系统和应用；中文/IME 仍需在目标环境验收。剪贴板与文件通过独立的受控接口传输，GPU 视频模式同时接收远端声音。

[examples/model_client.py](examples/model_client.py) 只依赖 Python 标准库，可直接嵌入已有 Agent：

```python
import os
from examples.model_client import Desktop, ControlChanged

desktop = Desktop("http://127.0.0.1:3000", os.environ["MODEL_TOKEN"], "会话ID")
desktop.begin()  # 操作员点击“交给模型”后，记录新计划使用的控制权代次
image = desktop.screenshot()  # 作为图片交给模型
try:
    desktop.act({"type": "click", "x": 500, "y": 300})
except ControlChanged:
    pass  # 停止当前计划，等待新的人工交接
```

## WebSocket 连接与加密

本机默认网页走 HTTP/WS，网关到 MeshCentral 走 HTTPS/WSS，MeshAgent 也使用 WSS。给网关配置以下环境变量后，网页自动使用 HTTPS/WSS：

```dotenv
TLS_CERT_FILE=/path/to/fullchain.pem
TLS_KEY_FILE=/path/to/privkey.pem
```

也可以在前面使用支持 WebSocket Upgrade 的 HTTPS 反向代理。网页、REST、流保持同源；模型也应使用对应的 HTTPS 地址。浏览器通过 HttpOnly cookie 认证，凭据不放到 WebSocket URL 中。

## 帧率检测

桌面上方常驻显示「浏览器画面更新」与「浏览器刷新」。前者把 Canvas 图片块绘制、矩形复制合并到 `requestAnimationFrame` 周期，每个周期最多计一次更新，使用最近 1 秒滚动窗口；静止桌面为 0。后者估计当前页面的 rAF 调度频率，即使远程桌面静止也可能接近 60 Hz，不能当作远程桌面 FPS 或物理屏幕刷新率。后台暂停浏览器计数，断线清除实时数值。

Windows 及本机 GNOME/X11 可点击「双端检测 · 15 秒」。桌面出现一个 320×176 的无焦点测试窗口，按显示模式的频率生成动态图案（上限 120 FPS），同时显示实际生成 FPS。Windows 使用约 21 KiB 的原生 GDI 程序，经现有 Agent 控制通道自动下发，在已登录用户的交互会话启动，无需 Python、额外服务或端口；Linux 使用 Python 标准库和 libX11。浏览器解码图案中的帧号与校验位，显示「浏览器测试显示」FPS，与「桌面测试生成」FPS 对比；这能测出图案经采集、传输、解码后在浏览器中实际发生的更新。测试自动关闭，也可提前停止；交给模型、桌面断开、结束会话和网关退出都会停止测试。结束后保留测试均值。

此测试不直接测量 Agent 每次采集的完整帧，也不保证合成器或物理屏幕实际扫描了每一张生成图像。现有流缺少完整帧边界，因此图片块数、版本号、配置的 `STREAM_FPS` 都不能当作采集 FPS。图案局部测试也不代表全屏动画或其他网络条件的性能。

Linux 本机双端测试需在 `.env` 设置 `LOCAL_DESKTOP_NODE_ID` 为 `.local/local-desktop/session.json` 的 `nodeId`，并安装 Python 3、libX11、xrandr；自动发现唯一的 GNOME/X11 会话，或用 `VIRTUAL_X11_DISPLAY` / `VIRTUAL_XAUTHORITY` 指定。Agent 原始分辨率需与本机 X11 根窗口一致。Windows 程序由 `npm run build:windows-probe` 或完整 Windows 打包命令生成，支持 DPI 缩放，采集尺寸需与主屏或完整虚拟桌面一致。浏览器检测适用于所有已接入桌面；远端 Linux 和 Wayland 尚未接入源端测试。

## Xbox 手柄转发

浏览器自动检测本机 Xbox 手柄，按键、方向键、双摇杆和模拟 LT/RT 经现有 WS/WSS / MeshAgent 控制通道传给被控端的虚拟手柄。持有人工控制权且位于前台时自动转发，无需点击启用；可选按钮用于暂停或恢复自动转发。摇杆连续变化最高约 60 次/秒，已采样到的按键按下/松开及 LT/RT 越过按下阈值的变化即时发送，未变化时每 250 ms 保活。服务端保留按键变化顺序，只合并同一按键组合内的模拟量更新；最多排队 32 份状态，超过 250 ms 未发送则释放手柄并自动重连，避免回放陈旧输入。原生接收程序超过 2.5 秒未收到数据便归零，超过 5 秒自动移除设备。控制权交接、网页失焦、断线和拔出手柄都会停止，回到可控制的前台页面时自动恢复。驱动或启动错误间隔 30 秒重试。当前支持一个采用浏览器 `standard` 映射的手柄；ViGEm 振动回调会自动回传到当前网页接入的实体手柄，没有实体手柄或浏览器不支持振动时自动忽略。

1. 运行 `npm run build:gamepad` 构建原生组件；Windows 完整打包也会构建。交叉编译需要 MinGW-w64，Windows 上不需要编译器或 Node.js。
2. Windows 被控端运行新包中的 `install-gamepad-driver.cmd` 安装可选 ViGEmBus 1.22.0 驱动。脚本单独下载官方约 6 MB 安装器并核验大小、签名和发布者。接收程序约 45 KiB，ViGEmClient DLL 约 127 KiB，按需下发；不增加常驻进程。被控端在 `joy.cpl` 中显示虚拟 Xbox 360 手柄。驱动上游已归档，后续 Windows 更新需回归；已安装的 Agent 无需重装。
3. Linux 被控端需支持 `uinput`（内核 4.5+ 的 `UI_DEV_SETUP`），执行 `sudo modprobe uinput` 并让 Agent 有权访问 `/dev/uinput`。约 14 KiB 的原生组件按需下发，不依赖 GNOME/X11 或 Wayland 的输入注入接口；没有给所有用户开放设备权限。
4. 打开 **HTTPS** 工作台，接入手柄并按任意键让浏览器识别，连接并人工接管桌面后自动开始转发。浏览器的 Gamepad API 在局域网 HTTP 上不可用；请使用你自己的 HTTPS 地址，并确保浏览器信任其证书。网页侧会显示识别名称、按键名称、输入状态和转发计数。连接时每 500 ms 回传一次远端收到的按键状态；Windows 额外读取此虚拟手柄对应的 XInput 槽位，显示“本地按住 / 远端收到 / Windows 实际”，便于定位组合键丢失发生在哪一端，不记录进服务日志。

需要保留 HTTP 时，可在 `.env` 增加 `HTTPS_PORT=3443`、`HTTPS_CERT_FILE`、`HTTPS_KEY_FILE`，两种入口共用网关和会话。线上请使用浏览器信任的证书，或使用已有 HTTPS 反向代理。原 `TLS_CERT_FILE` / `TLS_KEY_FILE` 可将主监听端口改为 HTTPS。

## 资源与兼容性

- 网关使用 `@napi-rs/canvas` 还原 MeshAgent 图片块，不启动浏览器进程。没有观看者时不持续编码网页 JPEG；模型按需读取截图。
- 默认 5 FPS、JPEG 质量 70，保持原始分辨率；`STREAM_FPS` 支持 1–60，可设为 `60` 提高目标采集频率，修改后重启服务。该值是采集目标，不是实际帧率保证；实际表现取决于 Agent、画面变化、编码和网络，更高频率会增加 CPU 与带宽占用。网页首次观看获得完整 JPEG，后续直接复用 Agent 压缩图片块，避免网关持续重编码整帧。
- 上游 Linux Agent 的 [采集间隔校验](https://github.com/Ylianst/MeshAgent/blob/master/meshcore/KVM/Linux/linux_kvm.c) 只接受 20–5000ms。Linux 被控端应设置 `STREAM_FPS<=50`；`60` 对应的 17ms 会被忽略，不能据此声称达到 60 FPS。真正支持更高频率需要更换或修改并验证 Agent 的采集实现。
- Agent 的间隔是每次采集/编码后的额外等待，不包含采集和编码耗时，所以设置 50 也不等于实际 50 FPS。网关在首张图像到达后再次下发参数，避免原生启动重置设置；本机局部动态图的短时测试约 32 次更新/秒，详见验证记录。
- 一张 1920×1080 的 RGBA 像素缓冲约为 7.9 MiB；这只是单个缓冲，不代表进程总内存。原生编码、图片解码、库本身和 MeshCentral 均有额外开销。
- 当前屏幕限制为 16,777,216 像素；单个待解码队列限制 32 MiB；每会话最多排队 128 个动作。默认最多 4 个共享会话。
- `npm ci` 安装的是完整 MeshCentral 分发包，包含本原型未使用的资产，安装体积仍有数百 MiB。本版优化了运行链路与 Agent 缓存，尚未制作裁剪后的服务端分发包。
- 网关、MeshCentral、被控端、目标桌面系统和应用应分别计量，不能把网关 RSS 当作整套资源占用。

网页侧边的「实时资源」每秒通过现有 WebSocket 更新网关 CPU、RSS 内存及当前浏览器连接的接收/发送速率、累计流量。CPU 按单个核心计量，100% 代表占满一核，多核可超过 100%；CPU 与内存覆盖网关的全部桌面会话，不包含 MeshCentral、MeshAgent、GNOME 或浏览器进程。未连接桌面时每 2 秒通过已认证的 `/api/metrics` 获取网关数据。

面板的网络数据从浏览器视角显示：接收是网关发给当前页面的数据，发送是该页面发给网关的数据，包括桌面图片块、状态、指标和操作消息。统计为 WebSocket 有效载荷字节，不包含 HTTP、协议头、TLS、TCP 重传和其他网卡流量；重连后累计重新计数。`/api/metrics` 中的网络范围则为全部观看连接。断线时页面会标记数据中断，并清除旧速率。

```bash
npm run metrics -- 10       # 采样 10 秒：仅网关 RSS、单核 CPU 百分比、网页出口流量
du -sh node_modules .local  # Linux 上查看安装及运行数据体积
```

Windows 10/11 Home、提权窗口、默认 UAC 安全桌面和 GNOME Wayland 依赖 MeshAgent 实际版本与系统，**本机测试不能证明这些兼容性已通过**。本项目不关闭 UAC，也不绕过管理员凭据。完整验收项见 [docs/compatibility.md](docs/compatibility.md)。

## 验证

```bash
npm run check
npm test
npm run smoke:mesh          # 需要 npm start：真实 MeshCentral 登录、设备列表、中继 cookie
BROWSER_EXECUTABLE=/usr/bin/google-chrome npm run smoke:browser
```

开发检查使用 Node.js 24 LTS；使用 Node.js 22 时需至少为 22.13，以满足 ESLint 10 的要求。`npm run check` 包含语法、格式及 lint 检查；`npm run format` 自动整理已纳入检查的模块。覆盖清单维护在 `eslint.config.mjs`，当前包含本轮整理的 RPC、远端脚本、模型请求、手柄、HTTP 入口及前端模型状态，后续整理其他模块时同步扩展清单。规则检查变量遮蔽、不可达代码、恒定逻辑表达式以及单行多语句。格式统一为两空格缩进、单引号及 LF 换行。

`src/agent-scripts/*.js` 中的函数由网关加载并发送到 MeshAgent 执行，必须保留 ES5 语法，依赖在远端函数内部加载，参数显式传入。网关和浏览器代码继续使用当前 Node.js 与浏览器支持的语法。

自动化测试包含协议重组、JPEG/PNG 还原、鼠标键盘编码、人工接管中断、跨代数拒绝、网页断开保留模型会话，以及 HTTP + WS + Mesh 控制/中继协议集成。协议集成使用可控的模拟 Agent；不将其视为真实 Windows 验收。

可选真实 Linux Agent 测试在独立 Docker 桌面里进行，不连接宿主机桌面、不安装宿主 Agent 服务：

```bash
docker build -t turnpair-desktop-test:local test/live
# 保持 npm start 运行，另一个终端执行：
npm run test:live-linux
```

测试创建临时设备组、启动 Xvfb + 官方 Linux Agent，验证截图与鼠标位置，并清理测试容器/会话/设备组。这个 X11 测试不等价于 GNOME/Wayland 验收。

浏览器测试使用开发依赖 `playwright-core`，需通过 `BROWSER_EXECUTABLE` 指定已安装的 Chromium/Chrome；它验证合成桌面的真实网页交互，不启动模型推理。生产安装可用 `npm ci --omit=dev`。

## 目录

```text
src/          网关、MeshCentral 适配、KVM 画面/输入、控制权
public/       无构建依赖的网页工作台
scripts/      初始化、启动、Agent 缓存、检查、指标与真实集成测试
examples/     模型客户端示例
test/         协议、会话、HTTP/WS 集成测试
docs/         兼容性验收与验证记录
.local/       本地证书、数据库、Agent 缓存及测试图片（不入 Git）
```

第三方项目与许可见 [THIRD_PARTY.md](THIRD_PARTY.md)。

## 自研 Windows 视频与组件热部署

默认 `VIDEO_BACKEND=native`：原创 DXGI/GDI 采集器调用 Windows Media Foundation 编码 H.264，通过 WSS 中继送入浏览器 WebCodecs，键鼠、模型、手柄与振动沿用原 Agent 通道。该视频通路无需 Sunshine/Moonlight/FFmpeg。Windows x64 完整安装包包含采集器，已有设备可执行 `NATIVE_AGENT_URL=wss://目标可访问的网关入口/ npm run video:deploy -- 'node//设备ID'` 热部署；网关读取新设备映射需要重启。浏览器访问地址始终来自当前网站。

工具栏的「低延迟」和「高画质」默认上限分别为 720p/60 FPS/2 Mbps 和 1080p/60 FPS/6 Mbps。采集器 v2 在持续积压或抖动时降低目标码率和采集频率，保留当前分辨率；稳定后逐步恢复。编码器是否接受实时码率调整由 Windows MFT 回报。低延迟模式默认关闭声音。WASAPI 使用 48 kHz 双声道 PCM16，有声时约需 1.536 Mbps；采集器跳过系统标记的静音包。浏览器按源端共同时间戳安排视频绘制和音频播放，诊断面板显示接收端累计跳帧和估计音画时差。

**自动选择传输**。视频从 WSS 开始。安装可选 `media-rtc` 并在 `.local/native-video.json` 顶层加入 `rtc` 配置后，浏览器还会协商 WebRTC/UDP。连续三个采样出现积压、抖动或往返时间明显偏高时，浏览器可切到已连通的 UDP 通道。UDP 断开或持续收不到视频时，原租约退回 WSS。设备到网关的采集连接和键鼠控制通道继续沿用各自的连接。公网中继的实际外层传输取决于 FRP 配置。

可用 `npm run smoke:native-video -- --bursty` 复现音视频包每 140 毫秒集中到达的情形。输出的 `measurement.receivedFps` 统计收到的视频包，`measurement.renderedFps` 统计浏览器呈现回调，两者共用同一个采样窗口。弱网下播放器会增加缓冲以减少顿挫，诊断面板的 `jitterBufferMs` 表示播放时钟预留的毫秒数。

部署时在网关工作目录的 `.local/runtime/` 放置同平台 `media-rtc`（Windows 为 `media-rtc.exe`）。`rtc` 只需配置已分配的 `minPort`、`maxPort`，经公网端口映射时再填 `publicIp`。例如已映射 UDP 4100～4101 时，使用 `{"minPort":4100,"maxPort":4101,"publicIp":"网关公网IPv4"}`，重启网关以加载配置。每个协商中的视频租约使用一个 UDP 端口。可用 `npm run smoke:native-video -- --rtc` 在本机验证自动切换与故障回退。

观看者退出时终止原生视频进程；兼容图像与模型截图按需唤醒。当前 helper 捕获主屏，UAC 安全桌面、多屏与 DPI 仍需真机验证，兼容画面通路保留。

`npm run build:commercial` 在 `.local/commercial-candidate/` 创建裁剪依赖与许可通知的独立候选目录，移除 MeshCentral 附带的 GPL RDP 模块、noVNC 和旧视频下载器。检查 `license-audit.json`：当前仍有原生 Canvas/浏览器资产通知与源码提供事项待核对，`releaseEligible` 为 `false`。不要在候选目录执行 `npm ci`，否则会重新装回完整上游包。构建不切换或重启线上服务。
