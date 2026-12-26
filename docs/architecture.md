# 架构与开发

## 数据路径

```text
浏览器
  ├─ 本机官方界面资源：HTML / CSS / JavaScript
  └─ 浏览器适配层
       ↕ WebSocket（HTTP POST / SSE 回退）
     本地 Node.js 网关
       ↕ 回环地址 CDP
     已运行的 Codex renderer
       ↕ 原有 electronBridge / MessagePort
     Codex App
```

前端资源从安装包只读读取，不复制进本项目，不重打包官方 App。网关不执行官方主进程入口，实际操作交给原有 App。

明暗模式、主题色和中英界面只应用于启动中心与登录页，不修改官方工作区。浏览器通过 `codex2web.appearance` 和 `codex2web.language` 两个本站存储项记住偏好。语言切换保留真实地址和路径；未知原始诊断消息不做猜测性翻译。

## 主要文件

| 文件 | 职责 |
| --- | --- |
| `src/windows-app.mjs` | 查询运行进程和商店注册，区分进程路径、专属执行别名和应用 ID |
| `src/mobile-assets.mjs` | 识别聊天文件选择和复制入口，按需适配浏览器响应并提供检测计数 |
| `src/discovery.mjs` | 安装路径、版本、资源指纹与通道检测 |
| `src/asar.mjs` | 只读访问官方归档 |
| `src/cdp.mjs` | CDP 连接、超时和待处理请求清理 |
| `src/desktop-bridge.mjs` | 选择 App renderer，注入和重建连接 |
| `src/renderer-agent.js` | 兼容属性式和函数式启动信息，调用原有 bridge，转发消息与端口 |
| `src/server.mjs` | 认证、资源服务、客户端隔离、上传、管理接口 |
| `src/network.mjs` | 动态读取网卡地址，生成 IPv4／IPv6 访问网址和 Host 白名单 |
| `src/websocket.mjs` | 基于 Node 内置模块的 WebSocket 帧、双向 gzip、保序、心跳与背压 |
| `src/assets.mjs` | 有界资源缓存、gzip／Brotli、并发请求合并及 ETag |
| `src/storage.mjs` | 只读统计文件位置与大小，区分运行文件、只读来源和内存缓存 |
| `src/icon.mjs` | 从本机 App 启动页提取 Logo 几何路径，供页头和标签页使用 |
| `src/app-lifecycle.mjs` | App 状态检测和安全启动 |
| `web/bridge.js` | 网页调用适配和 MessagePort 中继 |
| `web/recovery.js` | 限次重连探测、草稿与附件保护 |
| `web/mobile.js` | 触控布局、文件选择、上传与本机复制 |
| `web/theme.js` | 启动中心的明暗模式、14 组配色及浏览器偏好保存 |
| `web/i18n.js` | 启动中心中英切换、首次语言检测与路径保护 |
| `.github/workflows/release.yml` | 跨平台检查后打包源码、校验文件并发布 Release |
| `scripts/start.ps1` | 唯一 CMD 的后台启动入口 |
| `scripts/independent-process.ps1` | 经 Windows WMI 创建独立隐藏进程 |
| `scripts/run-gateway.mjs` | 从 Windows 工作目录取得隔离数据路径并写入启动日志 |

## 消息与端口

官方 preload 使用 `dispatchEvent(new MessageEvent('message', { data }))`，其 `source=null`、`origin=''`；窗口 `postMessage` 的 source 则为同一窗口。适配层接收两者并拒绝其他窗口／iframe 的消息。

新版数据 worker 在同一条连接消息中注册两个端口。manager 传递单端口及 hostId、generation。两端先装好接收器，发送前等待桌面注册完成。桌面主执行环境重建后，网关关闭旧调试连接并重新检测。网页只用只读请求判断是否可以恢复，限制五轮自动探测和每个标签页 30 秒最多一次自动刷新。

App Host 首批回复可能先于 HTTP 连接确认到达。浏览器立即注册端口接收端，待发队列则等待原生连接完成，避免丢失初始化消息或提前发送。端口数据保持顺序，二进制、BigInt 和 undefined 使用可逆编码。

默认使用同源 WebSocket：浏览器连续发出消息，网关按原生端口排队执行，避免把每条消息的顺序绑定到远程回执。独立端口与普通接口调用不共用一条执行队列。较大数据使用协商的 gzip 二进制载荷，解压后仍按接收顺序处理；这不是 `permessage-deflate` 扩展。

WebSocket 初次连接不可用时回退 HTTP／SSE。同一端口最多合并 64 条消息，通过一次本地调用顺序转发；WebSocket 在当前事件轮次后收集发送，HTTP 收集窗口 4 毫秒。WebSocket 最多同时等待 64 个回执，其余请求进入最多 8192 项、16 MiB 的队列，收到回执后继续发送，避免正常初始化突发消息触及服务端的保护上限。等待发送最多 60 秒，已发请求等待回执最多 30 秒。大请求和回复可压缩；SSE 的 gzip 使用 `Z_SYNC_FLUSH`，保持事件即时到达。两种传输均限制队列和数据大小，异常时明确报错，不静默重试写操作。

客户端和端口都有独立 ID。关闭网页会清理对应的端口和 Git 请求关联；断线不会自动重放未确认的写操作。

## 资源与弱网性能

官方资源异步读取，避免大文件读取阻塞消息转发。网关启动时预热首页引用的少量脚本／样式；64 MiB 内存缓存合并重复读取和压缩请求。页面使用包含 App 资源指纹的基础路径，静态资源可在浏览器长期缓存；更新指纹后使用新路径。未带版本的资源用 ETag 重新验证。HTML 包含独立客户端与会话信息，始终禁止缓存。

启动中心通过 `/api/storage` 展示安装包来源、程序文件、访问设置、运行信息、日志、上传附件和缓存占用。统计只读取目录和文件元信息，15 秒内复用结果；不进入目录链接，无法完整统计时明确显示已读部分。内存缓存大小是已缓存资源内容的字节数，另显示网关进程总内存，避免将两者混淆。浏览器 HTTP 缓存的目录和大小无法通过网页准确获取，因此不报告虚构数值。

`/api/cache/clear` 只允许主电脑的已授权会话调用。清理取消资源预热、释放资源与统计缓存，并在 `gateway.json` 保存新的缓存标识；新打开的工作区使用新资源网址，现有工作区的旧网址继续有效。配置、附件、原 App 文件和当前任务保留。勾选浏览器清理时返回 `Clear-Site-Data: "cache"`，不清理 cookies 或站点存储；实际执行取决于浏览器与安全上下文，其他设备的缓存不受此请求控制。

仅对明确的安装／进程常量 getter 做快照。动态值、权限、功能开关及带参数的 getter 保留原调用方式，避免因缓存改变官方 UI 行为。未知同步 getter 仍可能阻塞网页，不能承诺所有界面操作只有一次网络往返。

启动中心的“连接诊断”显示传输方式、待处理操作和最近的浏览器等待／网关排队／App 转交耗时。主电脑可查看所有网页连接的数值；其他设备仅可查看自己的会话。浏览器控制台的 `window.__C2W_METRICS__` 可查看本页往返耗时和同步调用次数。这些数值不包含聊天正文，也不能把模型推理时间当成网络时间。

`npm run test:browser` 以本机 TCP 代理在两个方向各增加 100 毫秒延迟，对比 20 条有序消息的 WebSocket、HTTP 合并发送和逐条 HTTP 基线，并检查双向压缩。测试数据可高度压缩；结果不能视作真实 VPN 或任意聊天的速度承诺。

## Windows 生命周期

普通 `Start-Process` 和 Node 的 `detached` 不保证脱离调用方的 Job Object。启动入口通过 WMI 直接创建 Node.js 进程，使用互斥锁合并重复启动。网关先监听，再异步检测安装包。错误显示在启动中心，用户可重新检测。

进程识别使用真实 EXE 路径。商店版优先使用路径已匹配的专属别名，别名不可用时通过 `IApplicationActivationManager` 激活注册应用。身份不明时停止启动。普通安装继续使用原 EXE。

App 正在运行而接口未开启时，启动器只提示用户保存并退出，不强制结束进程。停止网关只移除本网关的监听和端口，不关闭 App。

默认运行目录为 `.codex2web/`；测试可用 `CODEX2WEB_DATA_DIR` 指定隔离目录。

## 检查与测试

- `npm test`：无需 App 的归档、数据传输、认证、管理与进程检测检查。
- `npm run test:browser`：使用已安装 Chrome／Edge 和受控接口验证消息、App Host／Git 端口、初始化竞态及清理。
- `npm run test:windows` 在 Windows 上让一次性启动器进入退出即清理子进程的 Job，确认网关独立存活。使用独立调试端口，不接入正在使用的 App。
- `npm run doctor`：只读检查本机安装包结构，不代表完整功能已兼容。

GitHub Actions 在 Windows 和 Linux 上使用 Node.js 22 和 24 运行常规测试，另在 Windows 上运行浏览器与独立启动测试。

测试归档生成器只存在于 `test/helpers/asar-fixture.mjs`，不参与生产运行。测试文件默认使用系统临时目录，支持 `CODEX2WEB_TEST_TMP` 指定独立目录。测试完成后清理自己的随机子目录。可选截图目录 `CODEX2WEB_UI_PREVIEW_DIR` 只能位于测试临时目录下的 `codex2web-previews/` 中。

## 认证与边界

HTTP 请求检查 Host、Origin、会话和 CSRF。其他设备须使用访问密码；只有主电脑能管理密码、启动 App 和停止网关。CDP 仅连接本机回环地址。网页不能提交任意 JavaScript，只能使用适配层允许的调用。

WebSocket 升级同样检查 Host、Origin、会话、客户端归属和 CSRF；令牌通过子协议传递，不放在网址里。升级后继续验证会话与请求编号。连接断开且已有操作时销毁客户端，防止把旧连接当成可自动重放的会话。

共享需在主电脑勾选授权并配置密码；开启后通过双栈监听所有网卡，关闭后恢复只监听 `127.0.0.1`。Host 白名单随网卡变化更新，不按 IPv4 网段筛选，支持启动网关后再连接 VPN。地址列表不包含回环地址或浏览器无法直接打开的 IPv6 链路本地地址。

可信本机访问不要求额外登录。反向代理若把远程请求表现为本机连接，需要额外认证，不可直接当作已支持的公网方案。

远程会话默认保存在内存中，有效期 24 小时。用户主动勾选后，浏览器可保留最长 30 天的 HttpOnly Cookie，主机持久化随机令牌的摘要、设备标识、名称和固定到期时间。重启后恢复时重新生成 CSRF 值。每台主机最多记住 32 台设备。撤销会移除会话并立即清理关联的实时连接，过期会话每 15 秒清理一次。

更多限制见 [compatibility.md](compatibility.md)。
