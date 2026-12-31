# v2 分阶段实施和验收

生产入口仍为 Tauri。隔离原型包括 macOS 开发版与尚未在 Windows 真机运行的 x64 实现。自动通过不批准替换宿主。每轮记录基线提交和未提交内容指纹，按 [Phase 0](./phase-0.md) 分平台验收。

当前范围及手验入口见 [第十五轮架构审计](audit.md)。

## Mac 自动验证

从仓库根目录执行。需要 Node 22、Corepack、Rust stable（含 Clippy）、Xcode、Playwright Chromium 和 Node-API 头文件。非标准安装可通过 NODE_HEADERS 指定包含 node_api.h 的目录。以下命令只为当前 shell 设置路径。

```sh
mkdir -p artifacts/v2/bin
corepack enable --install-directory "$PWD/artifacts/v2/bin" pnpm
export PATH="$PWD/artifacts/v2/bin:$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH"
pnpm install --frozen-lockfile
pnpm --dir apps/desktop install --frozen-lockfile
node apps/desktop/node_modules/electron/install.js
pnpm v2:verify:mac
```

查看终端打印的 artifacts/v2/macos/提交前缀/verify-随机串/run.json。每条命令独立写日志，失败即停，缺失的命令没有执行。首轮安装和编译需要联网。Tauri 探针在 artifacts/v2/tauri/target 构建独立调试程序，使用独立 HOME、应用标识和本地开发服务器，记录启动响应后结束测试进程，不验证退出落盘。Electron 在独立会话加载 /app，复用现有画布。开发服务器只监听回环地址。不要在这些临时会话中编辑正式作品。

- [x] 快捷键按平台断言。浏览器固定轨迹绘制一笔，核对单条历史，通过工具栏和实际绑定快捷键撤销及重做，比较同一轮的导出图像。浏览器基线不覆盖原生输入。
- [x] 移除 undo、redo 的全局入口，改由挂载画布注册。旧画布卸载不能清除新实例。下一次按 legacy-uses.json 独立迁移历史跳转。
- [x] Tauri 和 Electron 共享 macOS V3 样本、时钟、坐标、笔触状态机。窗口移动和会话心跳按能力启用。Electron 仅实现原生输入和移动通知，存储走 Web 路径，无 .sutu 写会话。不能用于生产文档。
- [x] AppKit 主线程通过 NSView 获取所属 NSWindow，监听同窗口数位板事件。回调只采样并写入 512 项 Rust 环形队列，空转非空时非阻塞通知。每批最多 32 点、最多两批等待 ACK。满时仅合并同指针同映射的相邻拖动，其他溢出、失焦、移动和离开感应区以代次变化及空批次结束旧会话，经既有 proximity leave 收尾。真实设备时仍需排除误触、连续笔触和移动时在途旧点。
- [x] 快照几何和身份判定移至 packages/contracts，独立校验设备、插件代次、过期、外层目标和全景限制。此检查尚未接入真实写事务。

## 第二轮双宿主原型

- [x] 复用共享 crate 的坐标映射、V3、时间校正、WinTab 上下文与轮询线程。Tauri 保留原有命令和队列。Electron 主进程显式传 HWND，核对进程和线程、前台窗口、客户区原点和 DPI，等待驱动开启上下文。失焦和映射改变隔离旧代次，过载取消，窗口身份和映射错误中止。只支持单个绘画窗口，未验多窗口并行。
- [x] 在 Mac 交叉检查 Win64 的共享库、Node-API 桥和测试源码，构建 release staticlib。复现时先安装 Rust 目标 x86_64-pc-windows-msvc。在 crates/sutu-input、apps/desktop/native 分别运行 `cargo clippy --locked --target x86_64-pc-windows-msvc --all-targets -- -D warnings`。再在后者执行 `cargo rustc --locked --target x86_64-pc-windows-msvc --release --lib --crate-type staticlib`。
- [ ] 完整 Windows Tauri 交叉检查缺少 MSVC C 头文件。Windows 实机需构建 DLL、验证加载、驱动不可用、窗口关闭和句柄复用、跨屏 DPI、前后台切换、切换工具与拔插。还需确认驱动阻塞时的退出行为。
- [x] 临时启动器记录原始 V3 样本、笔刷处理点和显示队列提交标记。AppKit 区分普通鼠标、数位板和取消。Electron 批次每点 13 个数，最后一项为未经 V3 修正的驱动时间，零代表缺失。Tauri 同名字段 driver_time_us 可空。合成收笔没有驱动时间。
- [x] 统一微秒时基。每轮保留前后各 16 次 IPC 夹取样本与最小往返误差，保守预留 1 ms 计时精度。macOS 使用开机 uptime。Windows 用两个 QPC 读数夹取 GetTickCount64，扩展 pkTime 回绕并计入粗粒度误差。此估计无法裁决小于测量不确定度的差异。
- [x] 仅在测试启动器注入采样点和显示提交观察器，固定随机种子 17021、默认双笔刷资源、湿边、白底 8192²、短线和长线共 110 笔。保存配置、目标路径、负载的 SHA-256 及实际坐标和时间。首笔通过工具栏撤销和重做，解码 PNG 按 256 行分块核对整图 RGBA。每十笔空闲 2100 ms 启动真实自动保存和 PNG 导出，记录任务返回值及与画点重叠的时间。Tauri 持久化到临时 SQLite，Electron 使用 Web 草稿。不能据此宣称两端持久化成本相等。

### 一次运行两个隔离会话

在仓库根目录使用相应平台的原生构建。Mac 执行 `sh apps/desktop/build-mac.sh`，Windows x64 执行 `node apps/desktop/build-win.mjs`。随后运行 `node scripts/v2/pair.mjs`。先 Tauri 后 Electron，生成 artifacts/v2/pair-随机串/summary.json，关联两个会话原始文件。单独复现用 `pnpm v2:tauri --workload` 或 `pnpm v2:electron --workload`。自动场景从 Tauri 事件或 Electron MessagePort 送入模拟 V3，入口与处理点逐项对照，检查 110 条历史变更。不同浏览器的实际事件调度仍有差异。可用 `node scripts/v2/pair.mjs --audit session-甲 session-乙` 复核已运行的 Tauri 和 Electron 模拟会话。sameInput 比较逐点坐标、压力、倾角、旋转和阶段，不含实际到达时间。sameFirstStrokePixels 单列两个宿主首笔像素是否相同，差异需单独调查。

不要在模拟 V3 上再独立发送不关联的 DOM 笔事件。实测此组合可以产生两条历史，尚需真机核查原生与 DOM 并发路由。曾观察到 Web 草稿准备快照中断首笔、Tauri 后台快照被新编辑取消。自动场景在快照准备完成之后开始下一笔，同时记录实际重叠。保留生产的防干扰和取消逻辑。Web 后台草稿在执行时再次检查画笔活动，单测确认按下时跳过、收笔后允许写入。固定负载运行时由场景独占 Web 空闲计时，防止第二个自动定时器改变负载。仍需独立回归生产自然调度下刻意在快照准备中落笔的情况。

### 第二轮 Mac 实测

- [x] 严格检查、两宿主启动与模拟 V3 回放。统一窗口后两端视口 748 × 748，各自 1100 个输入与处理点逐个相符。每端 110 笔历史变化，10 次自动保存、10 次导出成功，分别有 9 次与绘画重叠。各自整图像素在首笔撤销、重做后正确恢复。
- [ ] 相同坐标和压力下首笔跨宿主像素哈希不同。同一宿主的重复回放也可不同。下一步先记录并锁定引擎实际使用的时间增量、随机种子和缩放，再按瓦片定位首个分歧，不能从现有结果推断为宿主渲染错误。另一次 Electron 窗口移动触发隔离后首笔未进入历史，需专门验证启动移动与焦点恢复。

### 第三轮 Mac 回归

- [x] 仅隔离自动回放在笔刷入口按索引注入 18 ms 步长和逐点种子，保留入口两种原始时钟并逐项比对。在手绘模式不替换驱动时间。记录 1100 个引擎样本和首笔笔印。sameEngine、sameInput、mirroredDown 和同一负载均为自动检查项。
- [x] 窗口移动、焦点重置与样本通过同一有界通道串行交付。拒绝过期代次，失焦保持隔离，移动后旧 drag 等待抬笔或新的 down。Electron 实际移窗后再开始首笔。两端首笔混入非可信 DOM 镜像事件，已验证不会额外创建历史。可信 DOM 后到仍走原有接管逻辑，物理设备双路事件待测。
- [x] 在 artifacts/v2/pair-J57b1N/summary.json 两端首笔整图哈希一致，各有 215849 个非背景像素。每端 110 条历史和 20 个成功后台任务，其中 18 个与绘画重叠。首笔导出按行保存最多 40 万个非背景位置和 RGBA，以便查找 firstPixelDifference。截断或缺记录时 null 不能判断一致，必须查 sameFirstStrokePixels。早期 pair-ZsIVeh 的 Tauri 稀疏记录采到了空白底图，不能据此定位历史分歧。
- [ ] 不能从单次相等推断任意 GPU 调度下逐像素确定。保持生产笔刷和提交频率，独立调查剩余分歧。复跑见 artifacts/v2/pair-r2TFY2/summary.json。两端引擎记录、首笔笔印和 215849 个覆盖位置相同，2 个像素的通道值相差 1。首个差异 (2914, 2540)，Tauri 为 RGBA (128,138,199,255)，Electron 为 (128,139,199,255)。差异位于笔印生成之后，尚不能区分合成、读回与导出解码。下次在这些边界逐级取样。编译及检查记录在 artifacts/v2/macos/round3，runner.log 首部指向逐项日志目录。Windows 只做输入库交叉检查和静态库构建。

### 第四轮 · 选区删除与提交快照

本轮直接接入 Tauri 与 Web 共用的现有画布，不依赖 Electron 放行。

- [x] App、命令注册表和移动工具驱动不再调用 window.\_\_canvasClearSelection。交互命令进入 src/document/actions.ts 的 selection.clear，再由挂载的画布调用 layerOperations/clearSelectionRuntime.ts。无选区时保留原有删除图层逻辑。
- [x] src/document/transactions.ts 用窗口内 workspaceId、会话 docId、documentEpoch、deviceEpoch、已提交动作 revision 和全画布像素变更计数校验目标。WriteTarget 另外绑定 layerId、选区生成号及遮罩 revision。当前仅支持每个渲染器一个活动文档，身份不跨进程持久化。显式请求不确认浮动选区，不追随排在前面的写入。交互 Delete 延续原队列对前序操作与已发起选区构建的处理。
- [x] prepareWrite 独占写令牌，校验图层、锁、画笔、变换、关闭状态与遮罩。GPU 复用暂存纹理、提交前复核与失败后的历史恢复。CPU 二值局部选区按 512 像素瓦片暂存，只写有选区覆盖的块，失败还原原区域。全选使用单次清除，羽化保持原始遮罩几何。CPU 区域快照和二值暂存像素预算为 512 MiB，不含羽化工作画布、GPU 和历史缓存。成功发布单条历史后 revision 增一。新增中途写入失败、历史失败、设备失效、切换文档、过期显式目标及撤销重做检查。
- [x] Web 闲时草稿通过 layerPngReader.ts 走 recovery 读取，不调用会结束笔画的 prepareCanvasSnapshot。落笔、版本变化、文档切换或写入进行中会跳过或丢弃本次后台快照，由空闲计时器重试。桌面恢复沿用元数据、会话和逐层版本复核，并检查写令牌。此处采用乐观一致性检查，不保留可供任意时刻历史读取的多版本副本。强制保存及退出路径单独处理。
- [x] Chromium 实际键鼠覆盖全选、局部套索、Delete、历史和工具栏撤销重做。独立 Web 场景按住画笔跨过空闲时间，再收笔并读取 IndexedDB。复现入口为 `pnpm test:e2e:nightly` 和 `pnpm exec playwright test -c playwright.functional.config.ts -g 'Delete respects lasso'`。
- [x] 隔离 8192² 模拟回放见 artifacts/v2/pair-YWnkfH/summary.json。两端分别 1100 点、110 笔、20 个后台任务、18 次重叠。原始文件 capture.workload.pixelStages 在 (2914,2540) 的 GPU 读回值已经不同，Tauri 的绿色为 138，Electron 为 139。各自到编码前、解码后的值均未改变。该点的差异可追溯到 GPU 读回或更早阶段。尚未分离着色器、合成与读回。
- [ ] 仍需逐个接入其他写入口，尤其历史跳转、填充与移动，统一跨操作 revision。先拆分 file.ts 的后台快照逻辑与 useLayerOperations.ts 的操作注册。设备失效时旧目标作废，使用已失效设备的清除被拒绝。独立 CPU 和替换设备路径有模拟覆盖，未实现全局冻结、设备重建、WAL 重放或 GPU-only Undo 恢复。宿主切换继续受真实输入和实际显示门槛约束。

扩展回归见 artifacts/v2/macos/round4。移动工具全套无界面 7 通过、6 失败，有窗口 9 通过、4 失败。用 Vite 读入第三轮 14a3f141 的修改前源码与原测试，分别为 6 通过、6 失败和 8 通过、4 失败。两种模式各自的失败用例与基线完全一致。本轮新增套索删除在两种模式都通过。无界面实例未取得 WebGPU 适配器，存在预览计数与浮动历史失败。有窗口实例出现画布取样透明及混合模式比较失败。保留原断言。对应日志为 move.log、baseline.log、headed.log 和 base-headed.log。runner.log 指向串行验证目录。

### 第五轮 · 图层写入和桌面增量恢复

基线为 70cd8d9d。以下路径在现有 Tauri 应用和 Web 画布生效，SQLite 恢复只在桌面启用。

- [x] 图层面板的不透明度、混合模式通过 src/document/actions.ts 的 layer.opacity 和 layer.blendMode 进入 src/document/layerProperties.ts。移除这两项 window 写入口。保留未挂载画布时的同一文档写入逻辑，挂载后拒绝的请求不会绕回备用路径。
- [x] 多选去重、整批校验、写令牌、渲染器失败回滚、历史合并及提交版本递增。悬停预览不进入历史和增量记录，预览期间阻止快照。属性撤销与重做沿用现有历史队列并记录结果，尚未将通用历史跳转迁入写令牌。
- [x] src/stores/file.ts 在完整自动保存成功并确认文档未漂移后绑定检查点。src/document/layerRecovery.ts 仅跟踪连续属性变更，按桌面持久化队列发送已发布的绝对值。Tauri 实测第二次属性写入曾因 GPU 基线重传被误判为新编辑。保留全量纹理版本供快照校验，另外计数逻辑编辑，CPU 基线同步不重复计入。
- [x] src-tauri/src/workspace/layer_recovery.rs 使用 SQLite 立即事务和 schema 1 聚合每层最新属性。检查活动及恢复头，首条绑定文档与世代，后续按检查点内连续序号写入，最后一条完全相同的重试幂等。恢复在同一读事务中覆盖副本并去除过期合成图和缩略图。历史检查点保持原值。完整保存同事务清除旧增量。
- [ ] 尚无通用像素日志、跨会话写者租约或完整设备重建。未获 SQLite 确认的变更可能丢失。其它像素写入、图层结构或设备世代变化会中断增量链，等待下次完整保存。损坏记录会告警并退回基线，尚无用户界面提示。设备世代测试只注入失效信号。

复现与证据位于 artifacts/v2/macos/round5。运行 `pnpm verify:v2`、`pnpm test:e2e:nightly`、`pnpm v2:recovery` 和 `pnpm verify:strict`，分别查看 v2.log、e2e.log、recovery.log 和 strict.log。恢复探针使用独立 Tauri 会话和真实 SQLite，初始保存由测试主动触发。运行 `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib workspace` 查看 workspace.log，单独运行 `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib large_canvas_recovery_preserves_every_pixel -- --ignored` 查看 large.log。

### 第六轮 · 本地文档适配器、属性历史和填充

基线 dcdfabfb。运行 `pnpm v2:api` 启动一次独立的 Tauri 测试会话。开发服务器只监听回环地址。脚本在新建的 256×256 画布上调用 src/document/localApi.ts 的 createLocalApi，打印结果后退出。没有注册全局 API、加载外部插件或开放 MCP 服务。

1. 宿主传入返回可信身份、代次、声明权限、实际授权和支持能力的函数。packages/contracts/access.ts 逐项检查。示例中的授权切换只用于内置测试。真正的外部写请求仍需要宿主授权界面和审计。
2. 发送 `{version: 1, op: 'document.inspect'}` 获取当前提交态文档和图层清单。返回的 target 含 workspaceId、docId、文档世代、动作 revision、设备世代、内容版本、选区代次、尺寸和活动图层。元数据只包含允许字段，不返回路径、缩略图或 store 引用。图层不透明度为 0 到 1。未维护内容包围盒，contentBounds 返回 null。
3. 将原样 target 传给 layer.snapshot。沿用恢复读取，不强制收笔或确认变换。仅支持普通画布活动栅格层的完整 PNG，选区使用有界 R8，坐标按文档像素对齐。最多 16,777,216 像素，PNG 加蒙版上限 64 MiB。每个实例只保留一个快照，按本地单调时钟 30 秒到期。asset.read 需要 target、snapshotId 和 assetId，返回独立字节副本。
4. selection.clear 只接受 version、op、target、snapshotId。需要 canvas:read、canvas:write 和对应能力。进入已有选区事务，在提交前重新检查授权、代次与目标。忙碌或过期时拒绝，成功后旧快照失效。没有实现生成图写入、资产固定、跨进程传输、完整色彩配置或不可信代码沙箱。
5. App 和命令注册表通过 layer.fill 执行 Alt+Backspace。fillLayer.ts 复用画布队列、选区等待、GPU 同步和写令牌，失败恢复 CPU 像素。仍使用整层历史快照，未实现增量像素日志。旧填充桥只在开发构建服务既有测试。属性历史通过 layerProperties.ts 的共享提交函数推进，渲染器失败保留原历史游标。图层面板与笔刷工具栏共用 OpacityRange。

证据位于 artifacts/v2/macos/round6。v2-final.log 记录 `pnpm verify:v2`，e2e.log 记录 `pnpm test:e2e:nightly`，strict-final.log 记录 `pnpm verify:strict`。api-final.log 和 recovery.log 分别对应 `pnpm v2:api`、`pnpm v2:recovery`。原始报告位于 artifacts/v2/tauri/session-wLITQO/report.json 和 artifacts/v2/tauri/session-S1nby8/report.json。前者记录了从 [20,100,200,255] 到透明再撤销到原值的取样和 65536 字节实测蒙版。设备失效仍为注入测试，未验收真实 Present 或数位板。

### 第七轮 · 局部图像置入、离线工具和像素恢复

基线 413499b0。入口为 `pnpm v2:patch`。命令构建带有 phase0-probe 和 custom-protocol 的隔离 Tauri 应用，再启动只读、授权写入、历史与恢复三个新会话。Vite 只构建静态资源。进程之间通过管道通信，没有开发服务器或 HTTP 监听。不会向正在使用的文档写入，也没有接入外部生成服务。

#### 本地 stdio MCP

先在仓库根目录运行 `pnpm v2:patch:build`。MCP 客户端使用仓库作为工作目录，以 Node 直接启动下列命令之一。关闭 stdin 结束会话。标准输出只传逐行 JSON-RPC，独立数据目录打印到标准错误。

```sh
node scripts/v2/patch-stdio.mjs
node scripts/v2/patch-stdio.mjs --allow-fixture-write
```

- 协商版本 2025-06-18，支持 initialize、notifications/initialized、ping、tools/list、tools/call。只读公开 inspect 和 snapshot，授权启动时才列出 place。每次工具调用串行处理，启动参数控制本次会话授权，请求参数不能提升权限。只供可信本地代码使用，尚无外部插件沙箱或用户文档授权 UI。
- 工具只访问本进程创建的 256×256 测试画布。宿主校验 docId、无文件路径、权限、能力和代次。snapshot 返回活动层选区 PNG、原始 R8 蒙版和坐标。place 要求 snapshotId、width、height、rgba 和 policy，输入为逐行 sRGB 直通 alpha RGBA8 的标准 Base64，宽高各限 512。没有文件路径、任意命令、网络或历史工具。audit.jsonl 记录会话授权、请求、拒绝、提交、退出，不记录图像数据。日志为本地诊断记录，未实现防篡改存储。
- src/document/localApi.ts 在第六轮基础上增加可选 scope=selection、image.stage、image.commit、image.result 和 snapshot.release。每个实例只保留一份快照和一个结果，30 秒到期，替换、释放和成功提交都会使旧身份失效。目标漂移后仍可在原租约内取回自己的暂存结果，不能直接写到新目标。暂未提供跨会话资产固定。导出先读完整图层再裁剪，保留原有画布预算，本地 API 暂存上限 4,194,304 像素。
- src/document/patch.ts 与 Canvas/layerOperations/placeImage.ts 按选区原点对齐，使用像素中心最近邻采样。reject 要求同尺寸，fit 居中保留未覆盖像素，cover 居中裁剪。按原始 R8 只混合一次，支持透明替换。仅允许未锁定的非背景栅格层。复核写令牌与授权后发布一条带区域的 CPU 历史，失败回滚。暂未支持附加羽化、合成图、新建图层或广色域。
- schema 2 在现有 SQLite 恢复记录中保存单层同一矩形的最终 RGBA，最多 65,536 像素，基线最多 16,777,216 像素，要求无偏移的匹配尺寸 PNG。保留 schema 1 属性恢复。不同区域或其它像素编辑会中断连续日志，需下次完整保存。SQLite 确认前仍可能丢失变更。此处只测受控置入及对应撤销重做，没有覆盖任意笔画、多块事务或真实掉电。
- BlendModeOptions 由图层面板和渐变工具栏共用。历史面板通过 canvasHistory 注册接口跳转，移除 window.__canvasHistoryJumpTo 及两处允许量。

证据位于 artifacts/v2/macos/round7。patch-final.log 包含 stdio 测试与三次独立应用启动结果，audit.log 和 integrity.log 记录授权及数据库检查。原始会话分别为 artifacts/v2/tauri/patch-FVVZv0、patch-rFIBZV、patch-757zqZ。最后一组只在初始状态触发完整保存。四次逐字节比对活动图层 PNG 与恢复 PNG 的解码结果，每次 262144 字节，检查点保持 ws_bench_6b364d5a1a5d0dd0，历史深度为 1、2、1、2，日志序号最终为 3。v2.log、panel-final.log、workspace.log、large.log 和 strict-final.log 对应自动回归。未复测真实笔、Present 或 Windows 真机。

### 第八轮 · 本地逐次授权、区域读回和多层恢复

在图层面板选中未锁定的非背景光栅层，完成选区后打开「用 PNG 替换选区」按钮。选择本地 PNG 并按读取按钮，核对目标图层、版本、选区范围和前后图像。只有再次确认才把结果按原始 R8 蒙版写入当前层，形成一条历史。默认等比覆盖，也可选完整适配。预览限当前图层，不包含其余图层合成效果。正式入口不启动 MCP、网络或生成服务。第七轮的 stdio 工具仍只接受隔离画布。

- `src/components/LayerPanel/PatchDialog.tsx` 和 `src/document/patchApproval.ts` 每次打开都创建独立授权。取消、Esc、关闭、失效、完成均终止授权。读取和发布分别核对文档身份、代次、修订、图层、选区及设备。文件限 8 MiB，PNG 和选区各限 1,048,576 像素、单边 8192。每个对话框仅一个快照、一个待置入结果，快照有效 30 秒。内存保留最近 128 条事件，不含路径、文件名或像素。尚无永久授权、外部插件沙箱或跨会话资产库。
- `src/document/localApi.ts` 的 selection 快照直接调用挂载画布的区域读取器。局部接口限 4,194,304 像素，完整导出原有上限不变。CPU 读取矩形，GPU 仅请求相交瓦片并按纹理起点和行对齐复制。模拟 8192² 画布上跨四块瓦片的 4×2 选区只读回两块有内容的瓦片。该测试验证寻址与分配，未测真实 8K GPU 延迟。提交和历史仍需 GPU 同步。
- `src-tauri/src/workspace/layer_recovery.rs` 兼容读取 schema 1、2。schema 3 在同一检查点内按提交顺序应用绝对矩形，仅合并同层同位置同尺寸的旧记录。每层只解码一次，全部成功后发布。最多 4 层、8 个矩形、合计 65,536 像素，底图每层至多 16,777,216 像素，要求无偏移可编辑光栅层。超过预算保留上次可恢复状态，后续依赖下一次完整自动保存。独立 Rust 子进程写入两层、重叠和替换区域，填满八个矩形，拒绝第九个后在未提交的 SQL 更新中直接退出。父进程两次重开均恢复最后确认的像素和属性。尚未验证掉电、应用整进程强杀或任意笔画日志。
- `packages/contracts/board.ts` 是 Sutu 内可执行的协议 v1 参考实现。通过只读资产目录核对 ID、修订、尺寸和格式，支持 independent、full_version、region_patch。按板串行更新，保留最近 128 次确认，重复请求先查载荷再查板版本，版本冲突返回最新快照。来源修订独立于板版本。补丁必须携带 R8 资产引用和正确的逆矩阵映射，归一化单图批注投影到文档，世界坐标及跨图批注留在侧栏语义。测试包含 JSON 重开及冲突重试。当前只校验资产描述，未传输二进制、实现 daemon、连接外部项目或修改已有画板数据。
- 复现用 `pnpm verify:v2`、`pnpm v2:patch`、`pnpm verify:strict`、`cargo test --locked --manifest-path src-tauri/Cargo.toml --lib workspace`，大画布单独用同一 cargo 命令把 workspace 替换为 `large_canvas_recovery_preserves_every_pixel -- --ignored`。日志在 `artifacts/v2/macos/round8/` 的 verify-v2.log、patch-final.log、strict-tree.log、workspace-final.log、large.log。打包 Tauri 隔离 UI 会话在 `artifacts/v2/tauri/patch-1PoeVX/`。WKWebView 用生成的文件和 DOM 点击验证无效输入、超限、预览、取消、过期拒绝与单次确认。基线、写入、撤销、重做各核对 262144 字节，检查点保持 ws_bench_6b364fe44e41ef8。未操作真实文档或系统文件选择器。

### 第九轮 · 新图层、检查点转存与本地资产事务

- 图层面板入口改为「将 PNG 置入选区」。勾选「置入上方新图层」，预览右侧显示仅含选区蒙版的新层。确认时 `placeImage.ts` 对空白矩形应用原始 R8，提交新层、层序、激活选择和单条历史。失败撤销临时图层并恢复原选择与历史。撤销恢复原图层选择，重做按原坐标放回紧凑像素。关闭再启动恢复文档图层和像素，未持久化撤销栈。
- `placementTiles.ts` 将相交区域分别映射为 256 像素脏块和 512 像素 GPU 瓦片。已有层需基线可用，新层可从透明基线开始。上传不可用时请求整层刷新。CPU 仍有完整图层 backing canvas，现有层提交仍需同步。8192² 跨界上传测试使用模拟接口，不代表真机速度。
- `layerRecovery.ts` 预先统计同一区域替换后的预算。第九个矩形、第五层、超过 65,536 像素、结构性新增层与其撤销重做均请求完整桌面检查点。日志追加失败也会请求转存。保存队列按文档代次和编辑状态复核。写入成功与恢复点落盘是两个时刻，忙碌、磁盘故障或切文档时不能承诺最新改动已持久化。中断测试在队列确认后执行，SQL 事务内中断由第八轮子进程测试覆盖。
- `pixel_recovery.rs` 对超过 16,777,216 像素且最长边至多 8192 的非交错静态 RGBA8 PNG 用逐行解码、叠加和编码。真实 8192² PNG 跨界修改 2×2 后逐行核对全部像素。仍需扫描整张编码图，不等同于随机读取磁盘瓦片。
- `trustedTools.ts` 只激活编译时登记的本地 PNG 工具。显式读取时加载，重复请求复用同一会话。撤权使加载中、读取中以及已保留的旧调用句柄失效。未启用外部路径、外部 MCP 或插件沙箱。快照像素合同 v1 固定 sRGB、直通 RGBA8、R8 蒙版，按预乘颜色插值，单测覆盖 256 个蒙版值。没有切换工作色域或内部精度。
- `scripts/v2/board-store.mjs` 在独立目录生成协议 v1 本地包，同步单写者将描述、字节、谱系与幂等回执一起写入临时文件，刷盘后同目录重命名。输入仅限非交错 RGBA8 PNG 的 IHDR、IDAT、IEND 子集及原始 R8。每件最多 8 MiB、4194304 像素，资产合计最多 32 MiB。校验 CRC、解压长度、描述和 SHA-256。冲突不发布，重开后重试返回原回执。可执行命令为 `pnpm exec vitest run --workspace vitest.workspace.ts scripts/v2/board-store.test.mjs`。这是 Sutu 内隔离单进程原型，未接入 AGY、外部 ArtBoard 或独立服务，未做多进程锁与掉电验证。

#### 复现与证据

证据根目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/`，以下均为相对路径。

| 命令 | 证据 |
| --- | --- |
| `pnpm v2:patch` | `macos/round9/patch-ora.log`。隔离 WKWebView 通过 DOM 点击授权、置入、撤销、重做。强制终止整个测试应用，再由正常启动恢复两层，调用正式保存和打开入口，逐字节比对 524288 字节。文件在 `tauri/patch-WbidEx/fixture.ora`。九个不同区域写入、前八个复用原检查点、第九个转存后强制退出重开在 `tauri/patch-sF4ajx/`。两处 audit.jsonl 均记录 SIGKILL |
| `pnpm verify:v2`、`pnpm verify:strict` | `macos/round9/v2-tree.log`、`macos/round9/strict-tree.log`，资产 fixture 在 `board/fixture-Pq6kCo/bundle.json` |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib workspace` | `macos/round9/workspace2.log`。单独执行 `large_canvas_recovery_preserves_every_pixel -- --ignored` 见 `macos/round9/large.log` |

首轮隐藏窗口恢复卡在布局等待。隐藏时跳过动画帧等待，其他窗口设置 500 ms 上限。像素加载仍需独立就绪确认。测试未触及用户文档，未使用系统文件选择器。

### 第十轮 · 图层栈、移动与故障恢复

- 图层面板、菜单、应用键盘入口和命令注册表共用 `dispatchStackAction`。新建、复制、删除及重排走 `layerOperations/stackTransaction.ts`。多层删除跳过锁定层与背景层。准备时校验文档、设备、选择、源图层、渲染器、历史栈和写入权。等待读回期间禁止读取未提交快照。一次发布层序、选择与一条历史。失败恢复图层、像素、顺序和历史。空白惰性层无需分配全图，已分配的删除和复制仍可能需要整层 RGBA。旧历史条目继续兼容。
- `moveTool/moveWrite.ts` 将 GPU 初始放置及脏瓦片登记纳入同步暂存。两者都会改变内容计数。暂存后允许镜像上传，拒绝外部编辑、过期选区、设备或文档切换。指针抬起时再仲裁发布。整层 CPU 平移在历史异常时用原画布回滚。浮动选区最终锚定、GPU 失败后的完整回滚、合并和普通笔画历史仍有独立旧路径。
- `document/checkpointRetry.ts` 合并待写请求。失败后按 250、1000、3000 ms 重试最新完整快照。切换文档或设备失效使旧代次退出，重试不重放编辑。退出等待实际写者与待转存任务，仍须最终保存确认。当前每个渲染器只有一个活跃文档。
- 移除四个删除和复制的全局桥。按 `boundaries.mjs` 的 __canvas 词元计数，src 从 168 降至 136，含脚本和 E2E 从 232 降至 186。实际与允许值逐文件一致。清单见 `scripts/v2/legacy-uses.json` 和证据中的 `remaining.json`。
- 本地 ArtBoard 合同增加批注创建和解决。暂停准备资产后先提交解决，再释放准备。旧版本被拒绝，刷新后同一操作仅新增一个资产，重开后重放确认相同，拒绝整板覆盖。限同进程串行发布和最近 128 条回执，未连接外部服务。

#### 第十轮复现与证据

Mac 原目录 `/Users/apple/CodeProjects/sutu`，下表日志相对 `artifacts/v2/macos/round10/`。使用生成数据。未做真实断电、物理磁盘满、Windows 运行、实笔或显示 Present 验收。默认 Tauri 不变。

| 入口 | 结果与证据 |
| --- | --- |
| `pnpm v2:stack` | Node 22.24、sqlite3。隐藏 Tauri WKWebView 操作真实菜单、按钮和拖放，复制、新建、重排、删除、四次撤销再四次重做，每步只增一个版本。两次强杀重开，见 `stack-final.log`。故障由隔离 SQLite 触发器中断检查点写入，保留旧记录后撤除故障自动重试。单独复验见 `wal.log`、`artifacts/v2/tauri/patch-AGz6h2/audit.jsonl`。读事务钉住旧版本后终止应用和读者，主库逐字节未变，原目录 WAL 53592 字节，重开时主库、WAL、SHM 的 inode 均未变。恢复两层、新检查点和原像素，历史深度为零。 |
| 构建后依次 `node scripts/v2/patch-test.mjs`、`node scripts/v2/patch-ui-test.mjs`、`node scripts/v2/patch-layer-test.mjs` | 通过，见 `patch-tree.log`、`patch-ui-tree.log`、`patch-layer-tree.log`。含两层 ORA 524288 字节、像素日志超限与原目录重开。 |
| `d=artifacts/v2/macos/round10`，再执行 `node "$d/offline.mjs" && pnpm exec playwright test -c "$d/offline.config.ts" --headed` | 本机留存的离线运行器用 Vite 构建并拦截浏览器请求，无监听。移动工具 13/13 通过，见 `move-isolated.log`。原始诊断见 `trace2.log`、`probe.log`。修复旧填充入口、Mac 快捷键、合成后 WebGPU 交换纹理全透明读回和视口与文档尺寸混比。隔离浏览器 GPU 画布去除光标、面板和选区装饰，保留原颜色和零差异断言。截图只能证明采样时画面，不能证明连续每帧无闪烁。 |
| `pnpm verify:v2`、`pnpm verify:strict` | `v2-final2.log` 311 项通过，批注 fixture 在 `artifacts/v2/board/fixture-H5DPc5/bundle.json`。`strict-final.log` 2362 项通过、2 跳过、8 待实现，ESLint 126 警告、0 错误。 |

### 第十一轮 · 合并、图像导入、浮动锚定和笔画历史

- 图层面板及快捷键通过 `document/mergeActions.ts` 进入 `layerOperations/mergeTransaction.ts`。合并选中层、全部合并和单层向下合并保留各自的目标规则。先同步待回读图层，再检查写入权、设备、层序、选择和历史。合并与双向重放共用安装和反向恢复。合并历史直接接管已经脱离渲染器的快照，省去二次深拷贝。旧全局合并桥已移除，src 的 __canvas 计数及允许量由 136 降到 121。
- 文件拖入和剪贴板图片沿 `useLayerAssetOperations.ts` 校验解码前的文档及渲染器，使用 `stackTransaction.ts` 发布带偏移量的局部像素和新图层。批量导入按文件提交，允许部分成功。未访问系统剪贴板。128×128 RGBA 导入的历史为 65536 字节。逻辑 8192² 测试检查没有调用整层读取，未测试 8K 整体性能。合并仍沿用 CPU 整层快照和临时合成画布，8192² RGBA8 单个缓冲区为 256 MiB，两层输入加输出历史约 768 MiB，尚不含临时画布。这是尺寸推算。
- `finalizeMoveFloatingSelectionSession.ts` 对锚定、选择和历史执行同步仲裁。初次切洞后预览抛错时尝试恢复 GPU 历史瓦片。锚定失败尝试恢复已有 CPU 备份或 GPU 历史。无法确认恢复时阻止当前会话继续通过事务入口写入和保存。此保护不等于完整设备恢复。
- `strokeWrite.ts` 绑定捕获时的目标和代次，结束时提交历史。普通笔画撤销及重做等待异步应用后才推进历史游标。指针及原生起笔检查写者，GPU 返回时校验协调器和待处理历史身份。底层画笔 GPU 命令与历史发布仍分步执行。已提交到队列的 GPU 指令无法靠代次校验撤回。
- `file.ts` 检查编码与检查点确认期间的目标变化。手动项目文件写入成功而恢复库失败时保留文件保存结果，并向用户报错、安排恢复重试。画布队列按渲染器与文档代次隔离。独立表面和复用表面的可运行测试位于 `layerOperations/writeIsolation.test.ts`。应用当前仍只有一个活跃文档及全局历史。

#### 第十一轮证据

根目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round11/`，对应隔离 profile 在 `/Users/apple/CodeProjects/sutu/artifacts/v2/tauri/`。

| 命令 | 结果 |
| --- | --- |
| `pnpm v2:import` | `import-final.log`、`patch-sN2dKV/audit.jsonl`。隐藏 Tauri WKWebView 接收生成 PNG 的 DOM drop，点击菜单合并、撤销两次、重做两次，强杀重开。每次读取完整 262144 字节与检查点对比，并检查代表性像素、顺序和历史深度。未使用 Finder。 |
| 同一构建执行 `node scripts/v2/stack-test.mjs`、`node scripts/v2/stack-fault.mjs`、`node scripts/v2/patch-layer-test.mjs` | `stack.log`、`wal.log`、`layer.log` 均通过。主库未变，原目录 `patch-OpZimA` 的 WAL 保留 53592 字节。两层 ORA 比对 524288 字节通过，超预算转存及重开通过。 |
| `d=artifacts/v2/macos/round11` 后执行 `node "$d/offline.mjs" && pnpm exec playwright test -c "$d/offline.config.ts" --headed` | `move-e2e.log` 13/13。Mac Chromium 离线应用回归，只证明浏览器采样。 |
| `pnpm verify:v2`、`pnpm verify:strict` | `v2-final.log` 347 项通过。`strict-final.log` 2373 项通过、2 项跳过、8 项待实现，ESLint 126 条警告、0 错误。首轮严格测试仍模拟旧合并桥，改为注册真实命令入口后保留快捷键单次消费断言。 |

### 第十二轮 · 笔画中断、变换历史、条带合并和文档切换

- `GpuStrokeCommitCoordinator.ts` 在准备、备份、写入和回读边界复核归属。同步回读要求瓦片常驻和逐块确认。失败时仅用同一目标的活动历史恢复，核对坐标并重读已影响的 CPU 副本。未确定恢复完整时拒绝保存和后续事务。后台调度器拒绝过期或无确认的读回，设备丢失且存在尚未同步的瓦片时保留旧检查点。未实现丢失设备后自动重建 GPU，更不能保证找回未持久化的最后一笔。
- `freeTransform/transformWriter.ts`、`layerOperations/transformHistory.ts` 和 `strokeWrite.ts` 把变换提交、笔画与变换回放纳入写者约束。分组校验层、历史身份和目标完整性，CPU 优先复用已保存的另一侧，仅对旧单侧快照读取当前层。失败反向恢复已触及图层。异步回放期间保留游标，发现竞争发布保留新栈并阻止保存。混合跳转按步骤提交，已完成的步骤保留。调整画布尺寸使旧任务失效，同一文档的已提交历史仍可回放。
- `mergeTransaction.ts` 在超过 1048576 像素时改用 `mergeBands.ts`。沿用 LayerRenderer 的合成规则，每条最多 128 行且按宽度控制单次 RGBA 像素块，历史按条带择小保存 LZ4 或原始字节。撤销、重做和失败恢复逐条写入。总内存还包含原画布、各层临时表面、编解码器和全部保留历史。噪声图像可能接近未压缩体积，主线程同步处理仍可能卡顿。
- `stores/file.ts` 在解码完成后核验最新请求、图层、内容、写者和文档身份，切换时清理历史和导出缓存。`desktopWorkspaceState.ts` 触发 GPU 同步队列、旧层和历史资源释放。当前为单活动文档串行切换，尚无并存标签页、各自的常驻引擎和多文档退出协调器。新文档发布后若像素水合失败，仍需完整的旧文档恢复策略。
- 命令、图层面板、应用新建和尺寸调整、快照准备共用 mutation guard。移除全局 `__canvasBeforeLayerMutation` 和 `__canvasBeforeSelectionMutation`。按 `scripts/v2/boundaries.mjs` 的生产 src 统计，允许的 `__canvas*` 引用从 121 降至 104，全部检查项从 193 降至 176。

#### 第十二轮证据

证据目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round12/`，Tauri 隔离目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/tauri/` 下日志所列的 patch 目录。均使用生成素材。

| 复现命令 | 结果与边界 |
| --- | --- |
| `pnpm v2:bands` | `bands-final.log`。离线 Chromium 使用实际合成器，513×391 与整图比较，8192² 按 257 行周期生成透明、半透明、正片叠底和不透明度样本，参考图独立整周期合成。64 条，单次最大读和写分别 4194304 字节。合并结果、两层源数据和重做累计比较 1073741824 字节，无差异。历史净载荷 3538794 字节，含生成、参考、解压和比对共 6325 ms。此处没有测量进程峰值或单独的用户合并延迟。 |
| `pnpm v2:import` | `import-final.log`。隔离 WKWebView 的 256² 导入、合并、双向历史和强杀重开通过。1025² 实际 DOM drop、图层菜单、撤销及重做按钮经条带分支比较 16810000 字节，红色区域 16384 像素。 |
| 同一构建执行 `node scripts/v2/switch-test.mjs` 或 `pnpm v2:workspace` | `switch-final.log`。原隔离目录重启后保存两份颜色不同的 ORA，交叉重开，拒绝两次排在切换之后的旧保存，检查新历史为空、三个不同会话和 524288 字节像素。过期导入、编辑中解码和竞争打开另有单测。 |
| `node scripts/v2/stack-fault.mjs` | `wal-final.log`。故障重试后强杀，保留原 profile 与 53592 字节 WAL，SQLite 主文件未变，重启验证恢复。 |
| `d=artifacts/v2/macos/round12` 后执行 `node "$d/offline.mjs" && pnpm exec playwright test -c "$d/offline.config.ts" --headed` | 离线 Chromium 串行 `move-serial.log` 13/13。并行验证时 `move3.log` 有一次连续拖动的 session-cleanup 超时，原样单跑 `drag.log` 3/3，根因未确定。 |
| `pnpm verify:v2`、`pnpm verify:strict` | `verify-v2.log`、`strict3.log`。分别通过 377 项和 2388 项。严格检查另有 2 项跳过、8 项待办，ESLint 126 条警告，无错误。GPU 故障为注入，未模拟硬件呈现。 |

#### 余项和一次集中验收

1. 可以立即推进曲线、整层清除、尺寸与选择历史的统一写者约束，覆盖混合跳转中断、设备恢复和检查点重试耗尽。将文件加载控制器从 file store 拆出，继续拆分图层面板和 App 的宿主桥。
2. 可以独立推进多文档预加载和水合失败回退、挂起任务取消、退出失败重试，以及高熵图像的磁盘瓦片历史、分时合并、整进程和 GPU 资源峰值量测。
3. 集中人工验收留待采集链完备后。双平台各自同机运行 Tauri 和候选宿主，实笔检查压力、倾角、快速收笔、窗口移动、失焦、跨屏和过载取消，再做 8K 双笔刷湿边叠加自动保存和后台导出，核验驱动到实际 Present 的配对与丢帧。另验设备实际丢失后的恢复提示、两文档切换、退出重开和导出。当前 Windows 实机、实笔、真实 Present、硬件掉电及磁盘耗尽均未测。正式宿主迁移仍关闭。

### 第十三轮 · 曲线、清空、尺寸事务与文档回退

- `src/document/surfaceActions.ts` 绑定画布实例，面板、图层工具栏、智能比例与调试入口共用动作。曲线取消、预览和提交检查原会话、目标、选择和设备代次，阻止重复提交。GPU 回读失败时保留 CPU 基线并丢弃不确定的 GPU 副本。`surfaceTransaction.ts` 在清空及改尺寸前核对回读、锁和写者，异常时回滚像素、选择和历史。尺寸回放校验所有者、尺寸和图层顺序。中心裁切沿用画布尺寸操作，没有独立裁切工具。调整仅覆盖曲线。调整尺寸仍需整层快照，不具备条带合并的内存上界。
- 清空与尺寸旧全局限开发模式，曲线旧全局已删除。生产源码 `__canvas*` 基线从 104 降至 66，全部计数从 176 降至 132。移动测试改用同一实例动作，保留原超时和像素要求。
- `src/stores/projectActivation.ts` 管理水合期独占写入和逐层异步检查。`parkedDocument.ts` 只保留一个非活动副本，限纯栅格、16 层以内，编码数据与预计解码各限 32 MiB。已有路径且干净的前文档可由菜单打开为未命名的已修改副本。即时加载失败可用符合条件的前文档恢复像素和路径，旧撤销栈不保留。缺少备份或延迟启动水合失败时阻止继续写入。尚无多标签常驻、脏文档后台编辑或任意大小回退。
- `src-tauri/src/workspace/layer_recovery.rs` 的 schema 3 可选清空前像素与绝对结果共存。`src/document/clearHistoryRecovery.ts` 仅对最多 65536 像素的整层清空恢复一步历史。校验恢复头、摘要、版本、区域、长度及解码后结果，只有当前空历史能安装，旧日志可继续恢复文档。未实现任意 WAL 重放、深历史及真实设备重建。

#### 可复查证据

日志位于 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round13/`。在隔离数据上运行 `pnpm v2:workspace` 后复用其构建。

| 入口 | 结果 |
| --- | --- |
| `node scripts/v2/surface-test.mjs` | edits.log。WKWebView 工具栏清空、撤销、重做、强杀后原目录重开再次撤销和重做。挂载实例执行 173×187 中心裁切及 CPU、GPU 曲线预览提交，红通道 20 变 235。裁切比对 391548 字节，另三例各 524288 字节。未覆盖曲线面板拖拽。 |
| `pnpm v2:workspace` | workspace.log。两份 ORA，三次会话，过期保存拒绝，菜单打开前文档副本，保存后注入损坏 PNG，原路径与像素恢复，共核验 1048576 字节。 |
| `node scripts/v2/import-test.mjs`、`node scripts/v2/stack-fault.mjs` | import.log、wal.log。导入合并重开、1025² 条带合并回放通过。故障重试后主文件不变，保留原目录 53592 字节 WAL 重启通过。 |
| `pnpm v2:bands` | bands.log。8192² 离线 Chromium 合成器，64 条，最大单次读写各 4194304 字节，1073741824 字节比较一致。含样本准备和比较共 6003.8 ms。单渲染进程 RSS 基线 113868800 字节，每 100 ms 采样，60 次最高 363757568 字节。不能据此推断瞬时峰值、整应用或 GPU 占用、用户操作延迟或 Present。 |
| `pnpm verify:v2`、`pnpm verify:strict` | v2.log 404 项通过。首次严格检查发现 Rust 最低版本兼容问题，改用 match 后 strict2.log 2395 项通过，2 跳过，8 待办，ESLint 126 警告、0 错误。rust-final.log 的 workspace::sqlite_adapter 9 项通过，改动 Rust 文件格式检查通过。 |
| `d=artifacts/v2/macos/round13` 后执行 `node "$d/offline.mjs" && pnpm exec playwright test -c "$d/offline.config.ts" --headed`，再追加 `--fully-parallel --workers=3` 复查 | move.log 串行和 parallel.log 三并发各 13/13。上轮移动超时此次未复现，根因未定，未据此调整调度。 |

人工验收沿用上轮集中清单，增加真实设备丢失期间曲线取消与切换回退。当前无实笔、Windows 真机、真实 Present、掉电、磁盘满或真实设备失效证据。保持 Tauri 默认。

### 第十四轮 · 选区写入、脏文档切换与尺寸历史

- `src/document/interactionActions.ts` 将透明度选区、羽化对话框、自由变换、切层前提交、混合预览、复制、上下文菜单和快捷取色绑定到挂载实例。卸载临时实例后还原先前绑定。生产源码扫描的 `__canvas*` 从 66 降至 19，剩余为开发驱动兼容和类型声明。透明度选区在读回、蒙版计算后才获取写者并检查文档、版本、设备、渲染器和选择请求。选区历史记录所有者，回放先校验再移动游标。羽化及变换入口完成适配，其他调整算法的事务覆盖仍需分别验证。
- 桌面 `openPath` 通过 `src/stores/desktopSwitch.ts` 在替换前等待草稿事务完成。由 `switchDrafts.ts` 按文档或草稿身份串行读写，同一事务写入 IndexedDB 目录和数据，文件菜单可按时间打开未命名脏副本或单独确认删除。独立草稿保留至手动删除，取消也可能留下备份。最多八份、编码合计 128 MiB，单份沿用 16 栅格层、编码及预计解码各 32 MiB 的边界。不支持的脏文档、空间不足或存储拒绝时阻止切换并提示先保存。加载期支持原取消命令默认 Esc，在布局或上传边界回退，不会强行中断正在运行的解码器。仅一个活动画布，草稿未保留撤销栈、临时选区和完整视口。IndexedDB 依赖宿主存储策略，不替代显式保存。
- 超过 1048576 像素的尺寸变更历史按不超过 128 行的条带读取，逐条在 LZ4 与原始数据间选较小者，撤销重做及回滚共用条带写入。尺寸操作本身仍需要渲染器分配画布，高熵历史总量仍随面积和层数增加。未交付磁盘瓦片索引、任意 WAL 回放或设备重建。

#### 验证与复现

日志根目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round14/`。

| 入口 | 结果 |
| --- | --- |
| `pnpm v2:workspace` | ws4.log。隔离 Tauri 强杀后重开原 profile，核对草稿 PNG 1768 字节。两份 ORA 交叉保存、旧保存拒绝、损坏 PNG 回退。缩略图 Meta 点击加载选区，工具栏撤销重做，与填充交叉回放。取消切换保留原像素，菜单恢复两份不同脏副本，存满八份拒绝第九次写入，无淘汰。原始审计见 artifacts/v2/tauri/patch-ao9zra/audit.jsonl。 |
| `pnpm v2:patch:build && node scripts/v2/resize-bands-test.mjs` | resize.log。WKWebView 先扩至 1025²，再裁为 513²，九条历史，工具栏撤销及重做比对 5255176 字节。 |
| `pnpm v2:bands` | bands.log。离线 Chromium 的 8192² 周期样本，合并与尺寸快照共比对 1342177280 字节，单次读写最大 4194304 字节，单层尺寸历史载荷 1179598 字节。单渲染进程 100 ms 采样 73 次，最高 RSS 381796352 字节，不代表瞬时峰值、整应用占用或 Present。 |
| `pnpm verify:v2`、`pnpm verify:strict` | v22.log 406 项、strict2.log 2398 项通过，另 2 跳过、8 待办、126 条 ESLint 警告。首次发现并行键盘监听及缺少草稿存储的旧夹具，改用命令路由并补齐存储拒绝测试后通过。新增尺寸宿主脚本另跑实际应用及边界检查。 |

#### 下一批独立完成条件

1. 逐个迁移其他调整与自由选区写入。以打开调整、预览、失焦撤销、跨文档迟到结果拒绝、混合历史跳转失败保持原游标及像素为准。开发驱动改走测试接口后删除其余 19 处声明和绑定。
2. 建立按文档、版本、图层和区域定位的持久化瓦片索引。以高熵多层 8K 超预算转存、校验损坏拒绝、失败保留旧检查点、重开后撤销和重做逐像素一致、退出清理无孤儿块为准。
3. 工作区扩展到多个有独立历史的脏文档，覆盖大图与非栅格资源。验证队列排空或失败阻止退出、取消逐层上传、重启列出所有未保存文档、单文档保存和关闭不影响其他文档。清理策略须避免草稿无限积累，保留用户删除确认。
4. 后续控制面、格式、插件、ArtBoard 和色彩按下表独立推进。真实设备丢失、硬件断电、实笔、Windows 实机与实际 Present 未验证。集中人验沿用第十二轮清单，默认宿主继续使用 Tauri。
### 第十五轮 · 按原文收口

以 [完整审计和集中验收](audit.md) 为当前范围，前面各轮余项保留为历史记录。主架构要求恢复已提交文档，明确允许丢弃不可恢复的 GPU 历史。无限撤销、多活动渲染器和任意深度跨重启历史移出阻塞清单。正式 Electron 切换仍关闭。

- `src/document/selectionWrite.ts` 和 `src/stores/selection.ts` 将全选、取消、反选、形状、羽化的最终发布接入写者。选区工具按起始会话拒绝迟到的回调，普通矩形和套索将蒙版和历史一起发布。自动填充仍按原有回调合并历史，交互中间态尚未全程独占。全选反选原先留下空蒙版与全图 bounds，现清空选区。局部反选从真实蒙版重建轮廓。羽化确认改为微任务，不依赖隐藏视图刷新。曲线已在第十三轮迁移，SDK 其他校色类型属于新增功能。
- `historyTraversal.ts` 在多步跳转失败后逆序补偿已完成步骤。核对表面、世代、栈顺序和身份，不覆盖并发历史。保存与本地控制面读取遇跳转返回忙碌。单步保留先锚定浮动选区的行为。补偿不是跨步隔离提交，版本可前进，无法安全逆转时冻结写入。
- `src-tauri/src/workspace/recovery_tiles.rs` 将绝对区域按 256² 网格拆成二进制片段，以检查点、图层、瓦片坐标和顺序建立 SQLite 主键。与摘要清单同事务发布，读取时校验尺寸、预算、顺序与重组摘要。新检查点事务清理旧索引。新读取器兼容原内联日志，旧程序无法理解新索引，降级前先显式保存。仅覆盖当前可恢复检查点的八个区域、四层、合计 65536 像素，超限继续转存完整检查点。没有扩展跨重启撤销深度。
- 修复 `pair.mjs` 的同引擎判定。此前只使用 mirroredDown，实际长度和差异判断未赋值。现在两端均须为 1100 点且内容相同。首笔像素差异仍单列，不能据此批准迁移。

#### 第十五轮证据

绝对目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round15/`。脚本使用仓库生成样本。排查过程日志保留，以以下最终文件为准。

| 入口 | 证据 |
| --- | --- |
| `pnpm v2:patch:build` 后 `node scripts/v2/selection-test.mjs` | selection-host.log 首次反选失败，selection-host2.log 确认羽化未发布，selection-host3.log 修复后通过。命令入口和矩形 store 提交、实际羽化弹层、点击撤销重做，5 次写入，比对 524288 字节蒙版。没有模拟实体笔 |
| 同一原生实现运行 `node scripts/v2/patch-layer-test.mjs` 和 `node scripts/v2/switch-test.mjs` | patch-layer-host.log 和 switch-host.log。新图层重启、双层 ORA、八区域后第九次转存、原目录强杀恢复、脏文档、过期保存和草稿上限通过 |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib workspace` | workspace.log 46 通过，默认忽略的大图项另用过滤器 `large_canvas_recovery_preserves_every_pixel -- --ignored` 跑过，见 large.log。rust2.log 含跨四格重组、写失败保留旧片段、同长度损坏回退测试 |
| `pnpm verify:v2`、`pnpm verify:strict`、`node scripts/v2/check-production.mjs` | v2-final.log 408 通过，strict-final.log 2406 通过、2 跳过、8 待办、126 条 ESLint 警告，Rust Clippy 通过。bundle-final.log 的 23 个生产分块均无旧画布符号 |
| 离线移动场景 | 设 `d=artifacts/v2/macos/round15` 后运行 `node "$d/offline.mjs" && pnpm exec playwright test -c "$d/offline.config.ts" --headed`，move.log 13/13。混合历史 GPU 拒绝注入及栈回退见 mixed2.log |
| `node scripts/v2/pair.mjs --audit session-9OEgEn session-tRknbh` | replay.log 指向 artifacts/v2/pair-Gn8pwm/summary.json，复用旧模拟数据，未重新采实笔。acceptance.mjs 默认仅帮助，negative.log 确认拒绝模拟报告 |

#### R16 交互仲裁、属性批处理和设备重建

基线 `2025ed50`。本轮仍使用 Tauri，证据根目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round16/`。下列命令从仓库根目录执行。

- `src/document/transactions.ts` 的 `documentWriteState` 直接读取活动笔画、移动和自由变换会话、选区指针及蒙版任务、曲线预览和退出状态。输入开始、事务准备及发布分别检查。仅相应工具收尾可越过自身占用。笔画内部衔接沿用原生路由器。选区忽略其他指针，取消、失焦、Escape 和捕获丢失回退起始选区。普通命令不能借用该资格。繁忙读取返回忙碌或延后，不强制结束交互。
- `src/document/layerProperties.ts` 接收显式目标和最多 128 项透明度、混合模式操作。先检查整批图层与数值，按顺序合并同一属性，更新渲染器失败时逆序补偿。成功一次发布图层树、版本、不可合并的复合历史及日志。返回改变的图层数，拒绝或无变化返回零。仅内部调用，未开放外部管道。
- `src/gpu/context.ts` 先作废当前设备，再通知画布，迟到的旧设备回调不影响新设备。`DeviceRecovery.tsx` 冻结写入，允许暂停或确认恢复。只接受此文档已绑定且仍是 SQLite 可恢复头的检查点。等待队列、水合和新设备，重建后显示时间及日志版本，丢弃不可恢复的 GPU 历史，安排新检查点。Rust 通过 SUWC 头返回实际重放序号和降级标志。日志损坏时提示并跳过清空撤销恢复。无匹配恢复点保留暂停，不能承诺未落盘的笔画。
- 首次严格检查暴露多边形套索连续按下问题。首次移动回归中移动工具设置的 `isMoving` 被重复计为独立选区写入，证据见 `debug/log`。改用实际选区指针和工具会话后按相同断言重跑。首次隔离构建的静态 GPU 导入产生循环分块并启动超时，恢复时按需载入后通过。

| 复现命令 | 证据与覆盖 |
| --- | --- |
| `pnpm v2:patch:build` 后依次运行 `node scripts/v2/rebuild-test.mjs`、`node scripts/v2/selection-test.mjs`、`node scripts/v2/patch-layer-test.mjs` | build-final.log、rebuild-final.log、selection-final.log、patch-layer-final.log。隔离 WKWebView 拒绝无效批次及旧版本，点击撤销、重做，主动调用 GPUDevice.destroy，点击恢复，校验新设备、262144 字节 RGBA、日志属性和后续写入。另验 524288 字节蒙版、双层重启和 ORA |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib workspace` | rust-final.log，46 通过，1 项默认忽略。含同长度瓦片损坏回退、重放序号和 SUWC 状态 |
| 设 `d=artifacts/v2/macos/round16/final`，运行 `node "$d/offline.mjs" && pnpm exec playwright test -c "$d/offline.config.ts" --headed` | final/move.log，13 项通过，离线加载实际应用，连续移动、取消、撤销、混合模式与选区像素 |
| `pnpm verify:v2`、`pnpm verify:strict`、`node scripts/v2/check-production.mjs` | v2-final.log 409 项通过。strict-final.log 2418 项通过、2 跳过、8 待办、126 条 ESLint 警告，Clippy 通过。bundle.log 23 个生产分块无旧画布符号。另见 target2.log 的 38 项定向测试，覆盖过期恢复头、降级提示和指针隔离 |

本轮没有测试真实驱动异常、断电、物理笔压、Present 或 Windows。未验证设备重新申请失败后的 CPU 绘制质量。尚未提供忙态只读镜像或任意像素、结构操作混批。下一阶段先交付控制面和可信宿主，其他缺口按 [审计](audit.md) 分开验收。

#### R17 受控读取与内置任务生命周期

基线 `15f1c0a5`。证据目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round17/`。本轮只用临时生成的文档和本地进程管道。

- `src/document/localApi.ts` 以 `api.spec` 返回当前代次获准的能力和单位。`document.inspect` 返回图层、选区与显式目标。`committedMirror.ts` 保存可独立复制的已提交元数据。交互期间仅当文档、设备和版本仍匹配时提供缓存。`asset.committed` 只复制已取得的图像或蒙版，不能在笔画中触发新读回。没有可用镜像时返回 BUSY。恢复和退出时拒读。
- `document.events` 按会话序号返回最多 64 条观察到的变化，包括图层身份、顺序变化和选区版本。游标过旧要求 RESYNC_REQUIRED，使用 inspect 重新取得游标。连续提交可能合并观察，事件不能用作恢复日志。`contentBounds.ts` 只索引新置入图层的实际非透明区域，后续未索引像素写入使其失效。未知与已知空图层分开返回。
- `gpuCanvasRendererReadback.ts` 按选区矩形裁切相交瓦片，只分配区域输出，逐片复查授权。CPU 使用已有合成画布，缺失时拒绝。合成结果是矩形内容，蒙版独立提供。合成授权不能用于写入。活动层置入沿用 R8 蒙版、单次写入及单步历史。
- `PatchDialog.tsx` 在图层面板打开，未同意前不授予读取。拒绝、撤回、只读合成和预览后确认写入分别记录任务、代次、文档和版本。审计保留最近 128 条内存事件。`trustedTools.ts` 仅加载编译内置 PNG 模块。模块加载、解码、读回和动作调用串行，每次最多 30 秒。撤权、退出和文档退役作废能力并发出 AbortSignal。已提交给浏览器的解码或 GPU 操作可能仍会完成，迟到结果不能继续发布。
- 真实文档没有外部监听器或生产 MCP 通道。`node scripts/v2/patch-stdio.mjs` 只启动隔离夹具，默认只读，显式 `--allow-fixture-write` 才提供 place。生产授权入口仅内置图层面板。本轮未安装插件，未验证不可信代码隔离、跨进程生产授权、任意像素和结构混批或无检查点 CPU 救援。

| 复现方式 | 证据 |
| --- | --- |
| `pnpm v2:patch:build` 后串行 `node scripts/v2/patch-ui-test.mjs`、`node scripts/v2/patch-test.mjs`、`node scripts/v2/patch-layer-test.mjs` | build-jobs.log、patch-ui-jobs.log、patch-jobs.log、patch-layer-jobs.log。隔离 Tauri 实际点击、任务审计关联、MCP 握手与读写能力、64×32 合成像素、新层边界、撤销重做、原目录重启及 ORA。忙态采用笔画活动标志注入，未测实笔 |
| `pnpm exec vitest run src/document/localApi.test.ts` | jobs.log。22 项覆盖代次、权限、过期、事件、超时、撤权、退出和迟到任务 |
| `pnpm verify:v2`、`pnpm verify:strict`、`node scripts/v2/check-production.mjs` | v2-jobs.log 420 项通过。strict-jobs.log 2429 项通过，2 跳过，8 待办，126 条 ESLint 警告，Clippy 通过。bundle-jobs.log 24 个生产分块未检出旧画布符号 |

#### 第十八轮 · 绘画控件与可关闭的显示校样

`packages/ui-kit` 提供 ToolbarGroup、IconButton、ColorSwatch、ScrubSlider 和 NumberInput。工具栏、图层与笔刷不透明度、调色面板沿用原样式和输入精度。SchemaPanel 的条件字段、忙态、取消和错误反馈可在独立沙盒验证。主题变量只覆盖局部。笔刷类型与全景投影归入 `src/engine`，旧路径兼容转出。依赖检查覆盖直接引用，尚未验证完整传递依赖图。

平面 WebGPU 画布可从 `Toolbar/ProofMenu.tsx` 选择灰度、载入 .cube 或关闭。默认关闭，不改变已有文件。v1 只接受单位域 sRGB RGB 三维表，红通道最快，边长 17、33、65，文件上限 16 MiB。启用时使用视口大小的中间纹理，末端着色器解预乘、三线性采样 RGBA16Float 表、按原 alpha 重新预乘。内置灰度按 sRGB 解码、线性 Rec.709 加权、sRGB 编码生成。关闭或文档退出释放校样资源。表精度不代表文档工作精度。

受控 PNG 置入识别 ICC、其他色彩标记与高位深并提示浏览器解码限制，可取消。输出为 sRGB 非预乘 RGBA8，蒙版为 R8 覆盖率。未实现受控 ICC 转换与嵌入导出、HDR 或高位深工作文档。证据位于 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round18/`。

| 复现方式 | 结果与证据 |
| --- | --- |
| `pnpm exec vitest run src/document/displayProof.test.tsx src/components/{Toolbar,LayerPanel,ColorPanel} scripts/v2/boundaries.test.mjs` | ui2.log 79 项通过。sandbox.mjs 生成 kit.log、kit.png，覆盖越界拖动、小数、焦点、Enter、提交与取消 |
| `pnpm v2:patch:build` 后逐个执行 `node scripts/v2/proof-test.mjs`、`node scripts/v2/patch-ui-test.mjs`、`node scripts/v2/patch-layer-test.mjs` | proof-final.log 记录 15 个 GPU 样本。三档红绿蓝灰度分别为 127、220、76，半透明红为 64 且 alpha 为 128，全透明归零。256² 合成导出对比 262144 字节，历史深度和检查点不变。patch-ui-final.log 隐藏窗口一次超时，单独重跑 patch-ui-retry.log 通过，覆盖自生成 P3 PNG 提示、取消、蒙版置入与撤销重做。patch-layer-final.log 覆盖新层、ORA 和重启 |
| `pnpm exec playwright test -c artifacts/v2/macos/round18/offline.config.ts --headed` | move-final.log 14 项通过。viewport.log、proof-{0,1,2}.png 记录红、灰 127、红，校样中按住 450 ms 取到 #ff0000。零等待点击曾未取到颜色，未证明瞬时点击可靠 |
| `pnpm verify:v2`、`pnpm verify:strict`、`node scripts/v2/check-production.mjs` | v2-final.log 423 项通过。strict-final.log 2438 项通过，2 跳过、8 待办、126 条 ESLint 警告，Clippy 通过。bundle-final.log 检查 24 个生产分块 |

下一步优先核实 Present 身份关联和 Windows 交叉构建边界。真实数位板、屏幕呈现、刷新率和显示器校准均未测。Tauri 仍为默认宿主。

#### R19 · 交付审计与回放复验

本轮从 `cec937d7` 开始。代码提交 `0000d32d` 和 `72770770`。证据根目录为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round19/`，下文 R19 指此目录。完整范围及分平台操作见 [审计](audit.md)。

| 检查 | 结果与证据 |
| --- | --- |
| 吸管 | R19 pick-unit.log 45 项通过，pick2.log 两个浏览器用例各重复三次。正常抬起后只有原文档、世代、颜色、工具和会话仍匹配时可完成首个在途读。取消、新会话和过期结果拒绝。真实操作回归在 `e2e/move-tool.spec.ts` |
| Windows x64 | R19 sutu-input.log、native.log 和 win-static.log 通过，复现见本文件第 3 轮命令，加 `--offline`。完整 src-tauri 的 Clippy 在 libsqlite3-sys 缺 stdlib.h，release DLL 缺 link.exe，换 rust-lld 后仍缺 kernel32、ntdll 等导入库。见 src-tauri.log、dll.log、win-lld.log。未使用任何 Windows 机器，未确认 WinTab 实笔 |
| 原生时间 | R19 tools.log 确认 Metal System Trace 模板。独立 Swift 探针 `artifacts/v2/platform-kK0mQq/drawable.jsonl.error` 中窗口可见标志为真，drawable 0、1、2 回调身份匹配，presentedTime 全为 0。拒绝三帧，不能从回调时间推算呈现。即使探针成功，也只覆盖自有 CAMetalLayer |
| 身份校验 | R19 ledger2.log 57 项通过，涵盖平台链、校准、负载和分位数。reject.log 拒绝模拟 pair。没有实笔、真实内容与呈现配对、Windows 跟踪或 12 ms 结论 |
| 自动验证 | 依次执行 `pnpm verify:v2` 442 通过、`pnpm verify:standard` 2461 通过、`pnpm v2:formats` 41 通过、`pnpm v2:abr` 1 通过、`pnpm test:e2e:nightly` 9 通过、`pnpm lint:rust` Mac 通过，最后 `pnpm verify:strict` 2461 通过、2 跳过、8 待办，ESLint 126 条警告。R19 下各命令名将冒号换成连字符后加 .log 和 .exit。上述验证不含大画布双宿主门禁 |

两次 `node scripts/v2/pair.mjs` 原始会话分别见 `artifacts/v2/pair-kDQf3T/summary.json`、`artifacts/v2/pair-bKNqPU/summary.json`。前者定位故障，后者新增诊断，未改变生产保存返回值。运行 `node artifacts/v2/macos/round19/analyze.mjs artifacts/v2/pair-bKNqPU` 可重算两端稀疏像素差异和时钟括号。原始输出 R19 pair.log、pair2.log、first.json、second.json。

两轮都返回 1。两端各 1100 点、110 笔，计划、输入及引擎采样一致，首笔各自导出、撤销、重做一致。第二轮 Electron 会话 session-NSMQ0I 完成 20 项，18 项与输入重叠。Tauri 会话 session-8J7TEF 的 10 次导出及末次保存成功，合计 11/20。10 次均收到不同的 recoverable 检查点 ID。前 9 次在持久化调用与回执间进入了下一笔，`src/stores/file.ts` 在确认检查点后检查提交版本与忙态，拒绝绑定且返回 false。仅 9 项导出计入有效重叠。末次用 loadDesktopWorkspaceRecovery 读回 ws_bench_6b3670c8d8f2160，匹配最后回执、8192² 和单层。未验证该恢复图的全量像素或本轮重启恢复。没有把已过期回执改记为成功。

两轮首笔未截断，跨端恰有两个像素相差 1。Tauri 相对 Electron 在 (2914,2540) 绿色少 1，在 (2945,2591) 蓝色少 1。第一处 GPU 读回已为 138 与 139，各自 PNG 编码前和解码后均未再变化。暂不能区分着色器、合成与读回，没有改画笔、舍入或容差。第二轮首尾单调时钟偏移差 Tauri 171 µs、Electron 25 µs，各端最窄括号估计误差 1000 µs。此项为模拟会话时钟自检。

**Mac 真实采集诊断**　初次目标提前退出，保留 platform-uHdn89。延长隔离探针进程寿命后，`node scripts/v2/trace-host.mjs --record 80738 9` 成功，80738 只代表本次 PID。原始 `artifacts/v2/platform-n5MfxJ/metal.trace.zip`，R19 long.jsonl。运行 `python3 scripts/v2/metal-tables.py artifacts/v2/platform-n5MfxJ` 后查看 tables-6enp3bp3/diagnostic.json。按进程和命令缓冲 ID 匹配 3 次提交到 3 次呈现请求，表面依次为 420、627、420。仅有两条回调行，at-time 均为空，displayed-surfaces-interval 零行。表面 ID 会复用，无法按 ID 单独推导显示时间。没有把此独立窗口算作画布。R19 reject-export.log 记录真实跟踪配模拟入口被拒绝。

**尚未达到实笔验收条件。** 优先明确后台任务的完成契约。固定快照落盘、在保存途中出现新笔画、当前版本已受保护是三个可独立观察的状态。不能将旧快照绑定为新版本，也不能删除失败轮次。保留现有检查，补独立的重开内容核对和真实写入时段对照。跨端容差须在下轮采集前冻结。随后再复核实际合成帧身份及平台构建。

#### R20 · 冻结快照、批次精度和显示身份

起点 `aed5ddd2`，保存契约与两次完整回放基线 `c93f01ff`。证据根目录 R20 为 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round20/`。其余会话相对仓库根目录下的 `artifacts/v2/`。后续追加的单笔探针独立于 110 笔回放。所有笔迹均为隔离模拟输入。

**保存契约。** `src/stores/file.ts` 的 runAutoSaveTick 继续用布尔值表示是否可确认当前版本。可选的逐次 AutosaveAudit 仅在 SQLite 返回 recoverable 和检查点 ID 后记录冻结的文档、版本、世代和回执时间。状态先为 unconfirmed。会话写入和指标收尾完成后，目标仍有效才可绑定 current。后台同文档出现新笔画时记录 superseded，布尔值仍为 false，不绑定旧指纹。跨文档、设备失效、会话写入失败和强制退出期间的版本漂移均不能据此确认任务。写入前抢占、无回执和复用旧指纹不会生成新回执。测试覆盖旧版本完成后再次退出确实写入新版，以及既有回执不会被下次失败复用。

`scripts/v2/checkpoint-proof.mjs` 将任务定义为保存它实际捕获的版本。十次回执必须唯一，最后一次必须 current。模拟 Tauri 还须按 ID 在保留期内逐份查询 SQLite，以完整图层 PNG、尺寸、DPI、图层 ID、名称、种类、可见性、锁定、不透明度、混合和偏移的摘要比对冻结内容，再独立读取恢复头。摘要核对不计入原始写入时段。仅验证当前固定的单层场景。未关闭应用重开这两份 8K 会话，未做断电测试。Electron 原型沿用 Web 草稿存储，成功返回表示草稿写入完成，未验证 SQLite 恢复。

| 运行 | 输入、历史、保存与导出 | 独立像素检查 |
| --- | --- | --- |
| pair-Kb8G3Q，R20 pair1.log、review1.json | 两端各 1100 点、110 条历史、20/20 个后台任务。Tauri 9 次持久化与下一笔重叠，Electron 草稿 9 次，导出各 9 次 | 严格比较返回 1。两个像素各差一个通道值，最大差 1 |
| pair-Tj3rvm，R20 pair2.log、review2.json | 同计划、输入和引擎，任务全部完成。Tauri 8 次持久化与下一笔重叠，Electron 草稿 9 次，导出各 9 次 | 严格比较返回 0，首笔全图相同 |

完整回放均退出 0。每轮 Tauri 有 9 份过期回执和 1 份当前回执，全部读回匹配。恢复头分别为 ws_bench_6b3672d81d601c70、ws_bench_6b36738218c1e400。首笔各端撤销和重做恢复原哈希。独立核对命令为 `node scripts/v2/compare-snapshots.mjs artifacts/v2/pair-Kb8G3Q artifacts/v2/pair-Tj3rvm`，任一轮像素不等即非零退出。不得选择第二轮代替第一轮。

**同机最小复现。** 仅在隔离测试启动器执行。每条命令建立全新画布。--step 仅等提交计数到达指定点数，--burst 仅去掉前两个 move 之间的等待。普通回放和正式绘画没有引入这两种调度。调试读回限单笔合成探针或模拟显式导出。

```sh
node scripts/v2/tauri-smoke.mjs --first-tile
node apps/desktop/launch.mjs --first-tile
node apps/desktop/launch.mjs --first-tile --burst
node scripts/v2/tauri-smoke.mjs --first-tile --step
node apps/desktop/launch.mjs --first-tile --step
node scripts/v2/tile-numeric.mjs artifacts/v2/tauri/session-{DmPSco,VwwCpI}/report.json artifacts/v2/electron/session-{Y4OF3R,M9Sun1,iyDrIt}/tile.json
```

五个样本引擎哈希相同，见 R20 arithmetic-final.log。Electron 常规首两次 flush 记录主副笔印 35/13 和 34/13，连续送达时首次为 5/26，主笔印达到 64 后在 stamp.ts 内提前分批。连续送达重现了 Tauri 首轮的全图哈希。两宿主 --step 的批次、源半精度位型和全图哈希一致。该诊断证明提交分组能改变结果，未证明所有实时调度一致。

| 位置 | 提交前 rgba16float alpha 位型，分开与连续 | tileComposite.wgsl 普通绘制含 Bayer 抖动的独立计算，量化前 0–255 | rgba8unorm 图层 |
| --- | --- | --- | --- |
| (2914,2540) 绿 | 14597、14598 | 138.533021、138.442677 | 139、138 |
| (2945,2591) 蓝 | 14380、14381 | 208.511895、208.468426 | 209、208 |

两点均为白底，源 RGB 位型一致。不同的 alpha 在合成前已差一个 binary16 步长。独立算式对十个观察值全部吻合。直接复制、textureLoad 和中心线性采样一致，边界样本 138.49、138.50、138.51 均得到 138、138、139。未改变生产舍入、抖动或容差。后续可在固定分组下继续拆分主笔刷、双笔刷遮罩和湿边中间平面，若要求任意分组都逐位一致，需要另行评估累积精度、显存与笔感成本。

**Present 边界。** 运行 `sh scripts/v2/surface/run.sh webkit` 与 `sh scripts/v2/surface/run.sh chromium`，再用 `node scripts/v2/surface/analyze.mjs artifacts/v2/surface-对应后缀`。两个隔离窗口执行同一份本地 WebGPU 页面，提交 5 个带唯一标签的命令，未使用用户文档。结果仅用于检查公开接口。

- WKWebView 的 surface-25evVW 与 platform-fkimmQ。宿主视图树公开可见 CAMetalLayer 为 0。GPUCanvasContext、GPUTexture、GPUQueue 属性均未给出 drawable 身份。对拥有窗口的 PID 跟踪没有得到目标命令提交，不能由此断定其他 WebKit 进程没有执行。见 R20 webkit.json。
- Chromium 的 surface-ATGLCB 与 platform-Yno2Mw。首次 Electron contentTracing 返回二进制，保存在 surface-xn5K5U。改用隔离窗口内的 DevTools Tracing，未开网络调试端口。2413 个事件、无报告丢失，5 个标记只出现在 blink.user_timing。DrawAndSwap 和 CommitPresentedFrameToCA 各 5 次，后者只有 now_to_display。GPU 进程的 Metal 表中没有可用的呈现回调及显示区间。数量相同不足以证明首次可见。见 R20 cdp.json。
- 需要平台可审计的渲染资源到合成令牌、交换链或 drawable 代次及实际显示时间的映射。当前两套公开采集入口均缺少这条链。下一步需要带内容标记透传的 WebKit 或 Chromium 平台构建，或能导出同等身份的系统跟踪，随后才做实笔。物理笔、实际应用 Present、Windows 运行、延迟分位数均未测，继续保留 Tauri。

**验证结果。** `pnpm verify:v2` 459 项通过，`pnpm verify:strict` 2478 项通过、2 跳过、8 待办、ESLint 126 条警告，Mac Clippy 通过。见 R20 v2-final.log、strict-final.log。两次完整回放之后仅补充了独立诊断入口、测试和 Web 草稿回执字段命名，原始 Web 结果的 current 代表原布尔返回值，后续单列 webDraftCommitted。未修改默认宿主或生产绘画路径。

#### R21 · 可选 P3 导出、置入属性与 CPU 抢救

本地功能提交 `addf4137e248de0c5dc4401a764a0e42dcce6a60`，起点 `5a114375`。以下 R21 文件位于 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round21/`。

- 桌面快速导出的 PNG 选项默认关闭，每次打开及切换格式重置。仅从合成后的二维画布显式读取非预乘 sRGB RGBA8，按 CSS Color 4 转移函数和 D65 矩阵计算 P3，最后一次量化，alpha 原样保存。二进制 SR08 帧限制每边 16384、总计 16777216 像素，拒绝格式、尺寸及长度错误。上游高位深或其他配置的图像沿用置入时的浏览器降级提示。这里不解析任意用户 ICC，也不宣称恢复已损失的色域。
- R21 icc.log、f64.log 中，直接使用当前库转换的纯绿蓝通道得到 35，标准值 76。采用显式转换，moxcms 仅生成配置。首版配置经 ColorSync 读成 sRGB，见 colorsync.log。按 ICC.1 设置 D50 白点、D65 到 D50 色适应、四字节对齐，移除冲突的视频元数据。chart-final.log、color5.log 中红绿蓝分别为 (234,51,35)、(117,251,76)、(0,0,245)。macOS 转回 sRGB 后绿原色的红通道为 4，保留 8 位量化损失。export-profile.log 验证从真实菜单导出的隔离 fixture.png 为 Display P3。物理校准未测。
- `image.commit` 仅允许 new-layer 附带 layerOpacity，按 0.01 至 1 的百分之一增量校验。UI 显示原始像素和拟用不透明度。受控新层创建、像素与属性共用一次发布和一条历史。color5.log 对照 63%、持久化 0.63、撤销重做与原 profile 进程中断重开。此次重开时无在途 WAL，未测断电。普通任意动作混批仍待实现。
- 设备丢失后可主动另存当前栅格层 PNG。仅在写入冻结、代次和渲染器匹配时读取 CPU 画布，不尝试从失效 GPU 回读。拒绝迟到结果，不改已保存标志、不解除冻结。unit2.log 覆盖无检查点与过期拒绝。rebuild.log 覆盖真实 GPUDevice.destroy 注入和可解码 PNG，未驱动系统保存对话框，副本可能空白或过期。
- 隐藏 WKWebView 两次 UI 等待超时，见 color.log 和 color2.log。仅对隔离 Mac 测试构建禁用后台节流。color3.log 暴露持久化单位和 UI 单位的区别，最终分别校验两种数值。R21 numeric.log 重新计算 R20 五份原始分组记录，十项参考值吻合。仍有两处量化跨界，未重跑实时负载或改变容差。
- 验证入口与平台研发条件见 [审计](audit.md)。R21 strict3.log、v2.log、nightly.log、chart-final.log 分别为严格检查、架构回归、浏览器与 Rust 色卡。Tauri 独立汇总见 `artifacts/v2/functional-apNUF2/summary.json`。

#### R22 · 有界批处理、重建重试与区域失效

基线 `e79ef1a8`，代码提交 `892b35d24dcb16b0bd30203b97d0c98a79a2fe3b`。日志根目录 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round22/`。保持正式 Tauri，未重做平台呈现采集。

| 范围 | 实现与拒绝条件 | 验证 |
| --- | --- | --- |
| 受控写入 | `document.batch` 使用 inspect 的完整 target，需读取和写入授权、独立 capability、有效插件代次。先校验整批动作、图层存在性和锁定状态，发布前复查授权及世代。同一属性按最后一项生效。限 128 项、1024 次图层引用、256 个不同图层和 64 KiB 逻辑负载，不分配像素瓦片。属性仅支持 `layer.opacity` 和 `layer.blendMode` | rebuild3.log 记录可信 API 一条历史、工具栏撤销重做。layer3.log 在已修改第二层时注入异常，补偿顺序为第二层、第一层，核对渲染器、文档、版本、脏标记和两栈 |
| 受控复合置入 | `image.commit` 对来源和区域各限 4194304 像素、最多 128 个 256 像素瓦片。源、蒙版、暂存、历史和新增 RGBA8 图层按逻辑容量合计不超过 384 MiB。独立补偿步骤失败则冻结。预算是准入估算，未实测进程峰值 | patch.test.ts、layer3.log。置入、同目录中断重开、双层 ORA 的 524288 字节对照及第九次日志溢出转存 |
| 设备恢复 | `cpuRescue.ts` 顺序编码有 CPU 画布或待填色的栅格层，保留 PNG 共限 128 MiB。失败时可选原始层另存。设备失效序号跨文档重置。加载失败只在当前恢复会话保留原检查点重试身份，确认成功后才请求新检查点 | deviceRecovery.test.ts 拒绝替代检查点并捕获加载中再失效。rebuild3.log 验证 GPUDevice.destroy、初始化再失败、可选旧层、重试后 262144 字节对照及后续写入 |
| 已提交读取 | 纹理写入和脏瓦片存储记录笔画、变换、填充、曲线、渐变及选区编辑，每层保留最近 8 次有界变更，最多 128 层、每次 256 格、每事件 512 格。版本断裂或超限则报告 full。事件窗口为 64。`region.committed` 只接受相同授权、版本、资产、租约及精确矩形。其他区域拒绝，不能用实时像素替代 | canvasContentActivity.test.ts、localApi.test.ts、layer3.log。应用中注入忙态核对已租用合成 PNG 与偏移区域拒绝，未测试物理持笔 |

复验先执行 `pnpm v2:patch:build`，再依次执行 `node scripts/v2/patch-layer-test.mjs` 和 `node scripts/v2/rebuild-test.mjs`。应用隔离目录在 `artifacts/v2/tauri/` 下的 `patch-Jz1RR7`、`patch-MCA4Xp` 和 `patch-kt8ELT`。架构、浏览器、严格检查分别见 v2-final.log、nightly.log、strict-final.log。

#### R23 · Tauri 独立功能验收

代码 `659dacb3a5428f809a776108226b7c73ef3f6692`。干净工作区执行 `node scripts/v2/acceptance.mjs --functional`，六步通过，原始汇总及分步日志位于 `artifacts/v2/functional-kFj7SN/`。以下日志位于 `artifacts/v2/macos/round23/`。范围和未测项见 [审计](audit.md)。

| 检查 | 结果 |
| --- | --- |
| `pnpm verify:strict` | strict1.log 通过，含类型检查、边界、Clippy、ESLint 126 警告、2491 通过、2 跳过、8 待办 |
| `pnpm verify:v2`、`pnpm test:e2e:nightly` | v2-final.log 468 项，nightly.log 9 项通过 |
| `pnpm v2:formats`、`pnpm v2:abr`、`cargo test --offline --locked -p sutu --lib` | formats.log 42 项，abr.log 一致性通过，desktop.log 105 项通过、1 忽略。初测 rust1.log 中生成的 sRGB 文本标签紧邻，改为仅作有界字节保留 |
| `pnpm v2:patch:build` 后分别执行 `node scripts/v2/stack-fault.mjs` 及追加 `--exhaust` | retry.log 验证自动重试。exitfault.log 验证 SQLite 注入失败、提示、取消退出、解除故障和重新请求检查点。原隔离目录强制中断，主库不变且 WAL 非空，恢复像素及历史深度符合预期 |
| 混合置入、授权与重开 | patch.log 验证历史写入失败和发布中撤权回滚。功能汇总中的 patch-layer-test.log 核对 ORA 来源配置和两个图层 524288 字节，color-layer-test.log 核对透明度与撤销 |

本次没有更改普通笔画精度或替换运行时。双宿主 8K 早期两像素差异、真实 Present 和两端真笔门禁仍未解除。

#### R24 · 公开呈现接口与实际笔印分组对照

基线 `21b1f398`。以下命令从仓库根目录执行。本机记录目录为 `artifacts/v2/macos/round24/`，原始隔离数据不入库。

- `node scripts/v2/surface/source-audit.mjs --public-source` 只读本机公开 SDK 和四个公开源码文件，每个文件上限 450000 字节。source-final.json 记录版本、URL、行号和哈希。此命令仅复核证据来源，永不签发实笔许可。源码判断与后续方案见 [审计](audit.md)。
- `scripts/v2/platform-present.mjs` 加严 Mac 输入要求。composites 和 events 必须共享 layerInstanceId 及非负整数 drawableId。layerInstanceId 在本次跟踪内跨进程唯一，图层重建须更换。composites 提供 submittedTime，events 提供 source 为 MTLDrawable.addPresentedHandler、estimated 为 false、observedTime。三个时间使用同一单调域的秒值，提交不晚于实际呈现，回调观察时间不早于呈现。旧记录缺字段直接拒绝。两个平台的每个首见 marker 只允许属于一个合成帧，同一 marker 可覆盖多点。解析器验证一致性，真实性仍须回查独立原始记录。
- `scripts/v2/precision-probe.mjs` 仅对 `--first-tile` 的合成输入，通过 Vite 在主笔刷 alpha 或副笔刷遮罩的每个笔印后插入 binary16 往返。原始 WGSL、真实输入、普通运行和门槛均未改。该实验只覆盖固定解析笔头的 8192² 双笔刷湿边首笔，未测持续吞吐。

```sh
node apps/desktop/launch.mjs --first-tile --step
node apps/desktop/launch.mjs --first-tile --burst
SUTU_TILE_PRECISION=primary node apps/desktop/launch.mjs --first-tile --step
SUTU_TILE_PRECISION=primary node apps/desktop/launch.mjs --first-tile --burst
SUTU_TILE_PRECISION=primary node scripts/v2/tauri-smoke.mjs --first-tile --step
```

将前四条命令打印的 session 目录中 tile.json 依次交给 `node scripts/v2/precision-review.mjs`。脚本检查引擎哈希、初始图、批次配对、数值参考、完整稀疏像素和全图哈希。组别不匹配时拒绝比较。也可将 primary 分别换为 secondary 或 both 做隔离消融。

| 舍入位置 | 分步首批 35/13 的两点 alpha 位型 | 连续首批 5/26 的两点 alpha 位型 | 两种分组的全图哈希前缀 |
| --- | --- | --- | --- |
| 原实现 | 14597、14380 | 14598、14381 | 6173980eb0b1、fd70f92dc1c4 |
| 仅副遮罩 | 14597、14380 | 14598、14381 | b3bb1a1a84c5、26d26a0fa081 |
| 仅主笔刷 | 14598、14382 | 14598、14382 | 均为 0c34768fe058 |
| 主副同时 | 14598、14382 | 14598、14382 | 均为 e6dca2a9c237 |

14 次隔离回放的输入引擎哈希与初始图一致，numeric.log 的 28 个样本均与读回数值吻合。Tauri 分步的主笔刷和同时舍入分别与对应 Electron 结果相同。precision-final.json 使用 Electron 的 dvFYya、7LjC0R、wfFotP、DblGan 四个 session，原实现分组间差 2 像素，主笔刷实验差 0，但相对原实现分别改变 36160、36158 像素，最大通道差 1，脚本按预期返回 1。拒绝上线。原两种输出本身不同，不可能用单一输出逐位同时保留。更高精度或固定分块需先明确规范参考并重新测量存储和延迟，不能用放宽容差代替。本轮没有重新做长时负载或真实呈现采集。

R24 的 v2.log 对应 `pnpm verify:v2` 485 项通过，strict.log 对应 `pnpm verify:strict` 2508 项通过、2 跳过、8 待办，ESLint 126 个警告，Mac Clippy 通过。解析器负例使用测试数据，未产生任何有效硬件回执。

#### R25 · 原生最终交换链可行性验证

- 代码在 `scripts/v2/swapchain/`。在 Mac 运行 `sh scripts/v2/swapchain/run.sh`。Clang 以 -Wall -Werror 编译成功，独立程序创建真实 CAMetalLayer 和两个 GPU 队列。原始记录位于 `artifacts/v2/tauri/native-final-Fp3kBd/frames.jsonl`，同目录 summary.json 为离线判定。
- 三帧分别为合成输入 41、42、43，内容版本 91、92、93，drawableID 0、1、2。共享事件值和目标像素均匹配。每帧一次 61440 字节 GPU 拷贝和一次单像素诊断。回执均为零，退出码 4，handoff=true、allDisplayed=false、webGpuContent=false、hardwareApproval=false。没有生成 WebView ledger。
- `artifacts/v2/macos/round25/` 中 probe.log、probe.exit 保存原型输出，v2.log 对应 `pnpm verify:v2` 503 项通过，strict.log 对应 `pnpm verify:strict` 2526 项通过、2 跳过、8 待办，126 条 ESLint 警告，Mac Clippy 通过。解析器 18 项测试包含人为构造的成功回执和过期、丢帧、预测、错配负例。真实窗口没有获得正时间。Windows 未编译运行。后续依赖和退出条件见 [原生交换链评审](native-final.md)。

#### R26 · Electron 离屏共享纹理

在 Mac 仓库根目录执行 `sh scripts/v2/swapchain/osr/run.sh`。现有 Electron 的真实 WebGPU 输出经 IOSurface 导入独立 Metal 窗口。原始记录位于 `artifacts/v2/osr-C9B1nl/` 的 events.jsonl、report.json 和 summary.json。版本拒绝、复制开销和各帧时序见 [原生评审](native-final.md)。三帧的实际显示均未确认，在线和离线检查都返回 4。未接入正式显示账本。

`artifacts/v2/macos/round26/` 中 final.log 和 final.exit 为原型结果，review.json 与 summary.json 一致。v2.log 对应 `pnpm verify:v2` 517 项通过，strict.log 对应 `pnpm verify:strict` 2540 项通过、2 跳过、8 待办，ESLint 126 条警告、Mac Clippy 通过。14 项 OSR 解析器测试的正时间为内存夹具，不计入实测。

#### 后续交付顺序与完成定义

按独立可验收的用户流程推进。已通过的入口转为固定回归。只有涉及输入、窗口、显示或性能路径时才重跑双宿主负载。

1. **文档事务与保存**。完善自动填充与多步跳转的会话隔离、超预算恢复保全和无检查点时的提交态重建，保留 R23 退出故障测试。
2. **工作区与退出**。明确活跃、驻留、未加载画布的所有权，覆盖超限转存、取消水合和逐文档资源释放。用两个隔离文档交叉切换、丢失设备、退出失败重试验证所有权。把已接入操作对应的全局桥逐条移除，按旧驱动回归。
3. **控制面、格式与插件**。独立进程复用同一 action 和共享格式，验证读写目标、跨会话资产清理、撤权、退出、导出像素与错误码。补格式 path/bytes 对照、受信任清单和生命周期释放，按真实组件收敛 UI 原语及弹窗键盘行为。外部工具接真实文档前另做身份与逐次授权。
4. **ArtBoard**。先用自生成旧版样本验证导入、裁切和扩边坐标、批注冲突与断线补拉，再单独交付带锁的独立进程及客户端。接外部项目需要另行授权。
5. **色彩与宿主门禁**。独立验收工作色域、精度与仅显示的 LUT，确保保存、导出和取色不受显示变换影响。正式 Electron 迁移必须先满足双平台真实数位板和可审计 Present 对照，之后再验三进程所有权、窗口生命周期、多屏和打包分发。当前保持 Tauri。

### 里程碑跟踪

| 范围 | 当前交付 | 下一步与依赖 |
| --- | --- | --- |
| 宿主与输入 | 隔离原型、V3 回放、进程跟踪命令及三段身份校验，R20 两轮保存及负载通过，首轮像素存在批次差异 | 先明确批次精度要求并补可审计的真实 Present 关联，再做双平台实笔、焦点和性能验收。默认宿主保持 Tauri |
| 格式与构建 | 第 3 轮共享核心、ABR 和 WASM 边界 | 逐格式迁移剩余宿主适配，维持兼容文件和 ABI 回归 |
| 四层写入口 | selection.clear、layer.opacity、layer.blendMode、属性历史、layer.fill、image.commit、图层栈、移动锚定、导入、条带合并、笔画和变换历史、曲线、整层清除、尺寸裁切、透明度选区、形状、反选、羽化、选区历史和跳转补偿 | 已有交互仲裁、有界属性批处理和可恢复路径。已覆盖新层置入与初始不透明度。剩余通用像素与结构混批、直接 store 写入和再次失效保全 |
| 保存与恢复 | 多层像素日志、8K 逐行恢复、超限转存、检查点故障重试、带 WAL 的整应用强制终止重开、双 ORA 切换与有界回退、小图清空一步历史、脏文档草稿、条带尺寸历史与 SQLite 有界瓦片索引、多层 CPU 抢救、重建失败冻结与重试 | 真实磁盘满、恢复降级提示和多文档退出恢复 |
| API、AI 与 SDK | 本地 PNG 授权、替换与新层、内置工具撤权、受控任务、部分忙态镜像、已租区域读取和增量瓦片事件、隔离 stdio MCP | 跨会话资产清理与独立宿主，外部客户端仍需独立身份和授权 |
| UI 原语 | 独立 ui-kit、工具组、数字输入、色块和 SchemaPanel 沙盒，R19 修复吸管快速点击 | 补对话框与面板生命周期，保留键盘和可访问性测试 |
| 色彩 | sRGB RGBA8 置入提示、可关闭的视口 LUT、受控 Display P3 ICC PNG 写出 | 缺通用配置转换和保留、高位深工作空间，实际显示校准另验 |
| ArtBoard | Sutu 内 v1 增量操作、资产字节持久化、幂等重试、批注并发和坐标合同 | 独立验证裁切变换和旧数据适配。daemon 与插件另行交付 |

### 真机入口和证据门槛

R19 的 `scripts/v2/trace-host.mjs` 仅采集诊断资料。Mac 通过 xctrace 录制指定 PID 并导出目录，Windows 通过指定 PID 的 PresentMon ETW 会话保留 CSV。二者均不能单独产生合格的内容映射。需来自持有实际表面和内容标识的跟踪提供方，缺任何一段均停止，不手填或猜测记录。

**平台元数据输入**沿用下方环境和计数器，另附 ledger。版本 1 要求 scope 为 webview-content、lostEvents 为 0、synthetic 为 false、与入口相同的 traceId 和与原始 ZIP 相同的 osTraceSha256。三组行均带唯一 recordId、traceId、synthetic 为 false、显示进程 pid、windowId、generation、surfaceId。原始内容和合成进程不同时，由平台记录证明二者到该显示进程的映射。不得直接套用父进程 PID。

- content 为 300 条 first-visible-content 事件，带下文 links 的原生输入、点和提交身份及 compositorToken。需要逐点首次可见证据。
- composites 为 composite 事件，以 compositorToken 关联精确 markers 数组和 nativePresentId。表面标识必须包含交换链或图层生命周期，nativePresentId 必须区分 drawable 的重复使用。
- events 以 nativePresentId 映射唯一 frameId。Mac 事件为 MTLDrawable.presentedTime，clock 为 CACurrentMediaTime。Windows 事件为 ETW-Displayed，clock 为 QPC，frequency 必须等于 ledger.qpcFrequency。Windows 包时间的粗粒度误差另计，不能宣称 12 ms 精度。

对每端执行以下命令。将 INGRESS 换为 summary 中对应的原始文件，HOST 为 tauri 或 electron，路径均指向同一 pair 目录。原始归档和独立提供方的元数据不得来自模拟会话。

```sh
node scripts/v2/platform-present.mjs INGRESS HOST-metadata.json HOST.trace.zip HOST-trace.json
```

导出器从三组记录派生 links 和 displays。review 会从 ledger 重新计算并检查一致性、归档头与摘要。来源真实性和「首次可见」需独立审阅原始平台轨迹，摘要不能证明数据真实。事件校验夹具见 `scripts/v2/platform-present.test.mjs`。

先从同一会话采集渲染进程 User Timing 与系统显示跟踪，保留设备、显示器、进程、窗口及校准记录。macOS 用 Web Inspector 或 Chromium DevTools 记录标记，配合 Instruments Metal System Trace 与 Core Animation 审核合成链。必须能从持有实际 drawable 的进程取得 presentedTime。Windows 用 Chromium 或 WebView2 跟踪的 User Timing 和 Viz 合成帧标识，结合 ETW 的对应交换链、Displayed QPC 与最终状态。保存原始文件为单个归档，使用 `shasum -a 256` 或 Get-FileHash 将摘要填入 osTraceSha256。归档摘要只检验文件一致性。

traceId 取自 workload.traceId。links 中的 marker 必须等于该提交的 sutu-submit-加会话 UUID、连字符和提交序号。links 与 displays 都需记录相同的 surfaceId、compositorToken、windowId、generation。现有公共 Web 接口不暴露从内容提交到实际显示的完整身份链。若无法证明首次可见内容与合成帧、显示表面的对应关系，保留原始文件并标未测，禁止用相邻时间戳配对。

平台采集器完成前暂缓正式手验。届时运行 `node scripts/v2/pair.mjs --manual`。每个窗口等 Capture ready，Shift+F7 在全新会话创建测试画布，预热 10 笔，Shift+F8 开始正式 100 笔。每组 10 笔中第 1、6 笔轻压起笔画长线，其余快速短线，正常收笔。看到 Pause 等到 GO，最后一组等到提示 Shift+F9 后按键保存，确认终端打印 ingress 文件，再关闭当前会话。独立复现使用 `pnpm v2:tauri --manual` 和 `pnpm v2:electron --manual`。另开临时会话验证失焦、移窗、跨屏、收笔和退出。禁止打开个人画稿。超过 150000 点整轮无效。目标路径哈希不证明手绘轨迹一致，仍须审计实际轨迹和驱动设置。

外部平台导出 JSON 保留 Phase 0 的 environment 和 counters。另需 traceId、physicalTablet 为 true、synthetic 为 false、ingressHash 为原始紧凑入口 JSON 的 SHA-256，build 为提交号。environment 中补齐字符串 osVersion、displayScale、powerMode、pixelFormat、resourceHash（scripts/v2/evidence.mjs 的 resources(profile) 紧凑 JSON 的 SHA-256）。逐帧 displays 每项含 event 为 present、synthetic 为 false、正整数 frameId。macOS 的 presentSource 为 Metal-presentedTime，使用已呈现 drawable 的 presentedTime 秒值。Windows 为 ETW-Displayed，提供 finalState 为 Presented、displayedQpc 和 frequency。仅列实际参与关联的帧。

links 按每笔 down、中间 move、up 排列，每项含 windowId、generation、bufferEpoch、strokeId、seq、pointerId、driverRawUs、pointIndex（从零开始）、submitId、frameId、synthetic 为 false 及 basis 为 first-visible-content。必须由外部跟踪证明该帧首次包含该输入。收笔允许无新笔刷点。关联失败、未校准、时钟漂移、混源和不完整负载均拒绝。夹具见 scripts/v2/evidence.test.mjs。

```sh
node scripts/v2/join-present.mjs tauri-ingress.json tauri-trace.json tauri.trace.zip > tauri.json
node scripts/v2/join-present.mjs electron-ingress.json electron-trace.json electron.trace.zip > electron.json
pnpm v2:pen tauri.json electron.json
```

- [ ] 仍缺 WKWebView 和 Chromium 合成器到实际 drawable 或 ETW 显示帧的可审计内容关联与平台导出器。R19 从三类外部记录派生映射并复算，脚本不能鉴别伪造的来源。Tauri 窗口身份需由外部跟踪提供。performance.mark、GPU 完成与 rAF 均不证明 Present。真实数位板、实际呈现、两平台九项分位数和主观手感全部未测。保留 Tauri，禁止据模拟数据放行。
- [x] 六个包共享根 Cargo.lock，默认构建 src-tauri。ABR、PAT 和笔刷库导入由 sutu-core-formats 提供，桌面保留重导出，WASM 移除四个源码引用。分别执行 `pnpm v2:formats`、`cargo test --locked -p sutu-core-formats --features parallel-import --lib` 和 `pnpm v2:abr`。WASM 固定串行路径。安装 wasm32-unknown-unknown 与 wasm-bindgen-cli 0.2.114 后执行 `pnpm v2:wasm`，可用 WASM_BINDGEN 指定工具路径。核对两套 JS、声明及二进制与当前仓库逐字节一致，见 round3/wasm-abi-final.log。
- [ ] 按里程碑表继续补齐事务、恢复、独立客户端和可信插件生命周期。外部 ArtBoard 服务及插件按联动文档独立交付，不进入当前原型。
