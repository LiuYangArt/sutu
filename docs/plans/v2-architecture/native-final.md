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
