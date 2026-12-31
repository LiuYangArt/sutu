# 原生最终交换链的可行性边界

R25 以 `7e3ca9ac` 为基线。仅验证独立窗口中的原生生产者与消费者。没有改变应用宿主、画笔、输入路由或图层渲染。现阶段不要发起用户实笔验收。

## 谁能提供纹理

| 位置 | 可用能力 | 缺失或新增成本 |
| --- | --- | --- |
| Sutu | `src/gpu/layers/GpuCanvasRenderer.ts` 的显示分支使用 `context.getCurrentTexture().createView()`，部分路径先经过 proof 再编码到输出。分层、变换、预览和天空球分支必须确认最终输出所有权 | 浏览器管理当前纹理的有效期。WebGPU 标准接口没有导出 IOSurface、NT 资源句柄和队列栅栏的操作。importExternalTexture 面向外部图像输入。复制到可映射缓冲再传回原生端会引入回读与额外上传 |
| WKWebView | 公开 SDK 可创建原生同级视图，自有 CAMetalLayer 可取得最终 drawable | 无公开的逐帧 WebGPU 纹理导出与完成值。R24 的 WebKit 内部缓冲委托不能直接从应用调用。需平台提供桥、定制内核或把最终渲染所有权移至原生。只添加独立叠层不能证明下方画布已显示 |
| Electron | 45.8.2 的 `OffscreenSharedTexture`、`SharedTextureHandle` 类型提供离屏合成结果的可能接口。macOS 是进程内 IOSurfaceRef，Windows 是进程内 NT HANDLE | 这是替代的离屏渲染模式。需先证实每个资源实际对应哪次内容更新、同步语义及保留期限。不能按 paint 回调顺序配对。原生消费者读取完才 release，禁止跨进程直接传指针。RGBA/BGRA/RGBAF16 句柄不保证 keyed mutex。现有桌面原型未接入该模式 |
| 两个原生端 | 可以共享会话、资源代次、提交与归还协议 | API 对象、句柄、所有权和时间源均为平台专用。不得把图层纹理当作最终合成画面，必须明确光标、工具覆盖、证明色彩、缩放和遮挡由谁处理 |

## Mac 独立实测

在仓库根目录执行 `sh scripts/v2/swapchain/run.sh`。需要 Xcode 命令行工具和当前图形会话。程序只创建自己的 160 × 96 窗口，约两秒自退出。输出目录含 frames.jsonl 和 summary.json。可用 `node scripts/v2/swapchain/review.mjs <frames.jsonl>` 离线复核。缺失或矛盾的记录报错，零时间返回 4。即使全部时间有效也只通过独立诊断，输出固定为 native-synthetic、webGpuContent=false 和 hardwareApproval=false。

1. 主线程创建窗口和图层，观察移动、尺寸、屏幕、缩放和关闭事件。一个进程、一个设备、两个队列、同一 IOSurface 的两个纹理视图，最多一帧在途。未进行跨进程句柄传递。
2. 生产者将合成序号 41–43、内容版本 91–93 写到 BGRA8 纹理的红、绿通道。生产队列发出 MTLSharedEvent，消费队列通过重新导入的事件句柄等待对应值。两端共享源存储，无中间 CPU 搬运。
3. 最终从 IOSurface 向真实 drawable 整帧 GPU blit 一次，另读回一个像素作为诊断，使用 256 字节缓冲。每帧复制有效负载 61440 字节。若按 3840 × 2160 BGRA8 和 60 Hz 估算，单向约 1.99 GB/s，另有源读和目标写。按 8192² 则每帧 256 MiB。均为理论字节量，未测带宽、持续吞吐或端到端延迟。生产方案应按视口尺寸验证最终合成，避免传输整张画稿。
4. 分别保留生产完成、消费完成和同一图层的 addPresentedHandler，允许回调乱序。收齐后再复用源资源。检查窗口和图层代次、drawableID、通道值、事件值、提交及观察时间。AppKit 可见标志不代表已显示。零时间表示未获得实际呈现证据，不据此推断物理显示器状态。
5. 跨进程升级需要受控 IPC 传 IOSurface Mach 权限和共享事件句柄，校验设备及资源描述，按槽位维护 ready 和 consumed 两个方向的单调值。槽位归还以最后一次读取完成为准。超时、设备失效、窗口重建须停止复用并排空旧代次。显示回执独立保留到确认或明确失败。

## Windows 等效验证方案（尚未实现）

需要 Windows x64、MSVC、Windows SDK、真实图形会话和可用的 DXGI/D3D12 适配器及 ETW 显示跟踪权限。Mac 未编译或运行此路径。下面给出下一项独立工程的执行顺序。

1. 建立独立 Win32 窗口和消息循环，固定 HWND、窗口代次和 adapter LUID。创建两条 direct queue，以及双缓冲 BGRA8 flip-discard 交换链。记录 QPC 频率和进程内相对时间，禁用合成样本进入实笔报告。
2. 同适配器创建可共享的 D3D12 DEFAULT 纹理和带 SHARED 标志的 ready、consumed 栅栏。用 [CreateSharedHandle](https://learn.microsoft.com/en-us/windows/win32/api/d3d12/nf-d3d12-id3d12device-createsharedhandle) 创建受限句柄，跨进程用 DuplicateHandle 给目标进程，再用 [OpenSharedHandle](https://learn.microsoft.com/en-us/windows/win32/api/d3d12/nf-d3d12-id3d12device-opensharedhandle) 打开。只给经过身份验证的会话，打开后关闭临时 NT 句柄。若接入 D3D11，先验证 ID3D11Device1::OpenSharedResource1、资源格式及实际同步合同，不能假定浏览器提供 D3D12 栅栏。
3. 等待上次 consumed，再将共享资源从 COMMON 切换至 RENDER_TARGET，写入与 Mac 对应的通道并回到 COMMON。生产队列 [Signal](https://learn.microsoft.com/en-us/windows/win32/api/d3d12/nf-d3d12-id3d12commandqueue-signal) 后消费队列 [Wait](https://learn.microsoft.com/en-us/windows/win32/api/d3d12/nf-d3d12-id3d12commandqueue-wait)。以 COPY_SOURCE 和 COPY_DEST 状态复制到当前后缓冲，诊断读回一像素，源回 COMMON，后缓冲回 PRESENT，再归还 consumed。资源屏障和执行同步均须具备。
4. 单写者逐帧 Present(1,0)，保存 HRESULT、[GetLastPresentCount](https://learn.microsoft.com/en-us/windows/win32/api/dxgi/nf-dxgi-idxgiswapchain-getlastpresentcount)、交换链代次和提交身份。以独立原始 ETW 事件确认进程、窗口、交换链、Present 历史 token 与最终 Displayed QPC 的对应。计数器、[GetFrameStatistics](https://learn.microsoft.com/en-us/windows/win32/api/dxgi/nf-dxgi-idxgiswapchain-getframestatistics)、栅栏和 Present 返回只能辅助核查，不能单独当作 displayed。没有明确映射就拒绝。
5. 分别运行三帧正常样本、主动丢弃一帧、错配版本、交换链重建和设备移除。要求正常样本逐帧核对 GPU 见证与真实显示，错误样本不得生成通过记录。重建前排空队列并释放旧后缓冲、句柄和事件。不要通过采样近邻补齐丢失事件。

## 继续条件

当前最小依赖是一个能返回非零真实回执的 Mac 图形环境，以及实际应用最终纹理和输入标记可审计交接的工程路径。先证明同一内容在两个宿主的最终表面可追踪，且丢失、遮挡及旧代次均可判拒。双端固定负载一致、采集预演可复现后才有用户实笔价值。改用原生交换链必须重建双宿主基线。R24 的两像素差异和原先的性能与可靠性门槛仍在。

## R26 · Electron 离屏 WebGPU 到 Metal

**可交接，未获得实际显示证据。** 使用现有 Electron 45.8.2、Chromium 156.0.8078.159、Node 头文件和 macOS SDK。库版本与源码对应。没有安装依赖、修改已安装应用或把这个诊断入口接入 Sutu。该路径只能用于支持离屏共享纹理的 Electron 测试窗口。

- [Electron 45.8.2 的对象合同](https://github.com/electron/electron/blob/v45.8.2/docs/api/structures/offscreen-shared-texture.md) 给出捕获时间、可能有间隔的计数、格式和资源句柄。[OSR 源码](https://github.com/electron/electron/blob/v45.8.2/shell/browser/osr/osr_video_consumer.cc#L129-L180) 在 Apple 平台克隆资源并用 IOSurfaceRef 填充共享句柄。引用由释放对象保留。frameCount 和 timestamp 均不能说明首次显示了哪次输入。
- 在 Mac 仓库根目录执行 `sh scripts/v2/swapchain/osr/run.sh`。构建独立 N-API 模块并启动隔离 profile。只打开本地 marker.html，渲染进程启用沙箱，不开放 Node、文件选择或原生桥 IPC。只有主进程将 paint 事件的受信句柄原样传入原生模块。指针属于当前进程，不能从文件、网络或页面解析，也不能发给另一个进程使用。
- 自制 WebGPU 片元着色器将 8 位输入序号、8 位内容版本和逐位反码编码为 32 条黑白带。仅一项请求在途。原生代码检查纹理格式和尺寸，从 IOSurface 创建 Metal 视图，拷贝到真实 CAMetalDrawable，再从目标读回整行并核对反码和期望值。真实负例将序号 41 的版本 90 交给等待版本 91 的消费者，drawable 0 因不符未调用 present。随后三帧 41/91、42/92、43/93 均匹配。标记是测试内容本身，不代表旧引擎画笔、8K 合成或笔迹的首次可见性。
- 没有得到浏览器生产端的显式 MTLSharedEvent 或同步值。接收边界是 OSR paint 对已捕获帧的租用。原生读取仅在租约内进行，Metal 命令完成和标记通过后才请求显示。主线程诊断性 waitUntilCompleted 保证 GPU 消费结束后再由 finally 调用 texture.release()。5 次 paint 均已释放，包括初始空帧和错误版本。实际交付不能照搬阻塞等待，需要有界异步归还、资源代次和可验证的生产者就绪协议。
- 源 IOSurface 映射没有显式 CPU 整帧中转。每个被检查的 256 × 128 BGRA8 纹理做一次 131072 字节 GPU 拷贝、一次 1024 字节诊断行回读。Chromium 内部合成或复制开销未知。不能称全链路零拷贝。以下毫秒值只来自一次三帧隔离实验。JS 请求至 paint 包含跨进程调用与调度，原生导入至等待结束包含 drawable 获取和命令编码。各自用同一时钟求差，列间存在重叠，不做相加或性能外推。

| 输入/版本 | drawableID | 请求到 paint | paint 到 release | 原生导入至等待结束 | GPU 命令区间 | presentedTime |
| --- | --- | --- | --- | --- | --- | --- |
| 41/91 | 1 | 4.745 | 1.361 | 1.096 | 0.0102 | 0 |
| 42/92 | 2 | 9.168 | 1.727 | 1.563 | 0.0101 | 0 |
| 43/93 | 3 | 4.507 | 1.248 | 1.061 | 0.0114 | 0 |

主进程独立窗口收到三次 addPresentedHandler，均为零时间。离线检查用 `node scripts/v2/swapchain/osr/review.mjs artifacts/v2/osr-C9B1nl/report.json`。退出码 4 表示没有取得全部显示证据。禁止将此结果导入正式呈现账本。没有发现可以向 WKWebView 同等索取纹理的公开接口。缺少实际显示回执、原画布身份映射和对照宿主方案时，到此停止该路径实验。
