# Sutu 原生 Rust + Slint 实施记录

**开发分支**：`v2/native-slint`。前置验证存档 `4cc0fca8`，原主线 `6d066be4`。原 Tauri 候选 `a194beb0` 与 Electron 实验 `7e1703be` 均保留，不合并，不替换现有产品。

## 架构选择与边界

- v2.3 原始设计保留在 [文档](sutu-desktop-architecture-v2.3.md)，其 WebView2 面板是先前的候选。2027-01-01 Slint 独立面板试验验证布局热更新 7 次中位 80.8 ms，已缓存依赖后面板单独重编 2.294 s，同一绘画进程、未保存画布、撤销重做均保留。见 [复验](../../../tests/v2-preflight/slint-ui/README.md)。不将离屏 CPU 小样视为原生同窗、实体数位板、GPU 或实际 Present。
- 新方案采用原生 Rust 绘画宿主 + 独立 Slint UI，目标不依赖 Tauri、Electron 或 WebView。保留原生线程拥有输入、文档、画布和历史，面板只能发版本化命令及读取状态。Windows 同窗嵌入、命中与焦点待验证。不得因 UI 修改重编整个绘画引擎。
- 先完成实际像素纵向链路（落笔→发布→撤销重做→保存→重开），再接入原生窗口、WinTab/Windows Ink、GPU 瓦片与 Slint 面板。每阶段保留固定输入、失败注入及像素回归；保留现版作为行为基线。

## 资产与复用

| 已有资产 | 本分支处理 | 边界 |
|---|---|---|
| `sutu-input` | 精确取自 `a194beb0`，只适配独立 workspace 构建 | 老 WinTab 后端和 packet stream 是参考，真实原生窗口所属线程的历史拷贝、独占、坐标映射需再验证；不能用具备状态机的测试等同真笔 |
| `sutu-core-formats` | 保留本地 v2.3 PSD 改进，复用 ORA 路径；下一阶段单独合并 ABR/PAT 等不冲突资产 | 原文件复杂结构、ICC/高精度和真实 Photoshop 尚未全部验收 |
| 事务/恢复/插件 | 复用旧方案的版本、忙态、异步失效、权限和失败用例。v2.3 先保留 SQLite 基线 | 不移植 TypeScript mutable store 或 GPU 提交状态作为新引擎；不将 ORA fixture 保存冒充 .sutu 崩溃恢复 |
| WGSL | 既有算法与固定轨迹作为参考 | 新原生 wgpu 绑定、权威 Mip0、局部高精度、显存预算、实际呈现须独立测 |
| Slint | 保留原始试验源码与锁文件；后续用只有命令/状态的协议替代试验中的整图传输 | 不让面板拥有第二份可写像素 |

## Rust 编译产物治理

复用旧候选根 workspace 的单目标目录、共享 lock、开发期精简调试信息、依赖不产调试符号、发布 strip/LTO 思路。新的根 workspace 只包含 Rust 原生模块及共享库，默认构建不包含 Tauri、Electron、WASM 或 Slint 试验。旧宿主和隔离试验 retain 各自入口，不迁移其锁或生成产物。原生 Rust 核心只使用根 `Cargo.lock`；独立 Slint 面板因独立依赖图与最低 Rust 版本，保留自身锁文件，但二者共享根 `target/`，不为每个子 crate 建立 target。Release 保留 `opt-level=3` 作为性能基线，需测量体积与笔刷吞吐后再决定更小的优化级别。默认编译只选择用到的依赖、图像特性与 Windows API；没有需要时不引入框架。开发模式 line tables、依赖 debug=0、测试 debug=0，发布 LTO、strip。缓存与产物不入 Git；不自动删除用户已有旧构建缓存。依赖或发布体积变化有实测报告再调整预算。

## 当前阶段

- 输入共享源码编译，Windows 原样 35 项测试通过。其 Windows 原生接入尚未开发。
- `sutu-native-engine`：真实多瓦片上 RGBA8 CPU 参考笔触和不可变根、单写者有序发布、重复与过期拒绝、撤销/重做、保存快照屏障、设备代次与失败；单幅单普通栅格层，仅用于正确性基线，不是 GPU 或高精度生产引擎。
- `sutu-native-storage`：共享格式库简单单层 ORA 冷路径，禁止覆盖目标，测试新文件保存重开逐字节校验。不是完整 PSD/PSB、.sutu 事务存储或断电验收；外部不可信文件尚未开放。
- 复验：`cargo test --offline --locked -p sutu-input -p sutu-native-engine -p sutu-native-storage`；共享格式库 `cargo test --offline --locked -p sutu-core-formats --lib`。真实笔压、倾角、Windows Present、多画板、GPU 运行时、Slint 产品 UI/同窗与复杂格式未测，不能发布替换现版。

### 第一轮 Windows 实测与构建边界（2027-01-01）
- 原生 workspace 锁文件 74 个包，初次未裁减的临时解析为 160 个包；共享格式的实际编解码依赖由 image 默认特性收窄为 PNG，保留已验证 image 0.25.9，未迁移旧 Tauri 的图像功能。格式库 8 项、输入库 35 项、引擎 6 项、ORA 纵向 1 项，共 50 项，严格 Clippy、依赖审计均通过。最低 Rust 声明 1.88（现有 PSD 代码 as_chunks），实际本机 1.99；最低版本未实编。
- `node scripts/v2/native-build-audit.mjs` 检查根 target、无重复 native lock、禁止 Tauri/WebView 构建依赖、跟踪产物与新文件规模；2 GiB 是初期诊断软阈值，不是引擎性能保证。测试与 Clippy 后本机原生 target 初测约 426 MiB，仅为本次原生小范围，不与旧完整产品直接同比。未清理原有旧工程缓存。
- 输入 crate 的 WinTab 文件 854 行为从候选原样迁移的单文件例外，上限 854；新增生产源码默认 800 行硬上限，不净增长旧大文件。旧 WinTab 代码不作为新原生宿主的性能证据。
- GitHub Actions 仅新分支触发原生 Rust 工作区 Windows/macOS 自动验证，无发布、签名、不用 self-hosted runner。新 UI 编译单列，不能把全部前端/旧 Tauri 构建带入原生默认任务。

## 第二轮 · 原生宿主与面板命令边界（Windows 本机）
- `sutu-native-host` 拥有引擎、笔刷配置、V3 捕获会话及面板租约；面板只收发上限 4096 字节的状态/命令 JSON，不接收画布像素。重新连接会撤销旧面板租约，保持原文档身份、未提交会话和历史。旧版本/重复请求/忙态明确拒绝，配置信息在起笔冻结。
- V3 入站按选定 backend、generation、pointer、device、stroke 与顺序校验；缺序显式撤销当前未提交笔画并要求 fence，绝不把不连续点用直线硬接。其他 backend 或过期 generation 不夺取输入。参考路径超出画布即拒绝；真实原生投影及画笔覆盖边缘策略待实现。现有可合并 Move 的 Electron 原型 packet stream 不进入新路径。
- Windows `PointerHistory` 只允许在拥有窗口的线程同步调用 GetPointerPenInfoHistory，校验完整数量、上限、笔类型并转成时间正序，保留 pressure 可选值（合法 0 不被当成缺能力）、原始坐标及时钟字段。重叠历史按完整记录去重，不合并不同采样。隐藏 Win32 消息窗口真实分发自定义消息后关闭，未注入系统笔事件。实际 WM_POINTER 历史捕获、WinTab 排他、DPI/跨屏、STA/GPU/Present 尚未实笔验证。该探针不等于可以实际画画。
- `cargo test --offline --locked --workspace` Windows 57 项通过（新增 4 项会话/UI 命令用例 + 3 项 Win32 测试）；Clippy 严格通过；`cargo run --offline --locked -p sutu-native-host -- --hidden-message-probe` 通过。原生根 lock 75 包，当前单一 target 662.4 MiB（含测试、Clippy、dev probe），仍无 Tauri/Electron/WebView。GitHub 上第一轮 Windows、macOS CI 均成功，第二轮以实际新提交的 CI 为准。后续接真实 Slint 面板、原生画布和 GPU；没有实体笔或显示结论。

## 第三轮 · 独立 Slint 面板与构建预算（Windows 本机）

- `sutu-native-protocol` 单独封装版本化命令/状态及 4096 字节有界消息；面板只依赖协议，不链接绘画、文档、输入或旧宿主。Slint 1.19.1 最低 Rust 1.95，与核心 1.88 的锁独立；二者使用根 target。面板默认仅软件渲染与离屏验证，窗口和预览为显式功能，不拉入默认核心构建。
- `scripts/v2/native-panel-proof.ps1 -Offline` 对实际 Slint 二进制 A/B 进行更换，同一宿主进程及文档保持，断开面板期间完成笔画，重连后撤销、重做共 540800 字节 RGBA 对照通过。第二次独立编译 1582.9 ms，宿主 SHA256 与修改时间不变，两个面板哈希不同。证据位于 `artifacts/v2/native-slint/panel-proof-*/summary.json`（忽略生成物，不提交二进制）。这是离屏软件验证，非真实同窗或实际 UI 热布局回归；真实数位板和 Present 未测。
- Windows 原生 58 项测试通过，核心与面板分别严格 Clippy 通过；第二轮 GitHub CI Windows/macOS 通过（53089014099）。`node scripts/v2/native-build-audit.mjs --panel` 验证锁与 target 边界、旧宿主和 UI 引擎依赖禁入。根锁 76 包；面板锁 524 包含可选/跨平台项，并非全部实际编译。合计开发 target 2360.3 MiB，已超过 2048 MiB 软预算；其中 deps 1635.4 MiB、build 392.0 MiB、incremental 295.4 MiB。此为测试+Clippy+两种面板编译缓存，不是发布包。继续逐阶段实测增长、记录核心/面板 profile 和依赖；不抬高阈值掩盖超标、不自动清除旧工程缓存。发布体积、GPU 吞吐、实体笔及 Present 未测。
## 第四轮 · ABR/PAT 笔刷资产复用（Windows 本机）

- 复用旧候选 `a194beb0` 的 `abr` 解码、笔尖/纹理、光标 LOD、笔刷库契约与内容哈希去重/双笔尖重映射；旧 `src-tauri/src/pattern` 的独立 PAT 纯解码器、类型也迁入共享格式库。原 v2.3 PSD 和 ORA 源码未覆盖，旧产品未修改。
- `brush-assets` 明确控制编译，默认核心路径不主动编译 UUID、SHA2、Rayon；`parallel-import` 独立可选。锁文件包含所有跨平台/可选包增至 111，不能等同默认编译数。包含 Slint 与本次专项编译在内的共享 target 2547.2 MiB，增长约 186.9 MiB，软阈值继续告警（不抬预算）。
- `cargo test --offline --locked -p sutu-core-formats --features brush-assets --lib` 44 通过、0 失败、2 明确忽略（仓库未提供 tahraart.abr、lingybrush.abr）。仓库跟踪 `liuyang_paintbrushes.abr`、`202002.abr` 与 `test_patterns.pat` 实测：ABR 内 13 个纹理全部 RGBA 解码；独立 PAT 13 个纹理路径/字节一致；双笔尖资源及重复导入映射测试通过。新默认原生 workspace 58 项仍通过，brush-assets + parallel-import 严格 Clippy 通过。CI 新增专项回归，默认核心依然独立。
- 仅为解析与资源规划层复用，并未接入新 GPU 笔刷、生产资产库的持久化或真实笔触；不宣称兼容任意不可信外部文件。真实板、GPU 与 Present 未测。
## UI 元素库（设计已确定，实施待 UI 阶段）

复用现版 UI 归类后先建统一 Slint 元素库，实现正式面板与 Dev Mode 菜单中的 UI Element Library 展厅共同引用同一元素、主题及交互。具体分类、隔离、验收见 [原生 UI 元素库](native-ui-element-library.md)。不改变当前 GPU / 事务阶段的顺序。

## 第五轮 · 硬件 GPU tile 执行器（Windows 本机）

- `sutu-native-gpu` 默认无 GPU 实现，host 显式 `--features gpu-runtime` 才链接固定 wgpu 30.0.2；Windows 本阶段只启用 dx12/std/wgsl，不启 GLES/Vulkan/WebGPU/Metal。Mac GPU 未接，默认核心跨端不受 GPU 后端限制。真实 GPU 启动拒绝 CPU 软件 adapter。编译发现 gpu-allocator 0.28.0 的宽版本区间选了 WinTab 的 Windows 0.56 导致 D3D12 类型不兼容；精确锁定 allocator→Windows 0.62.2 与 wgpu-hal 同版本，现有 input/WinTab/host 0.56 不变，锁与 feature audit 验证。
- 私有 GPU RGBA16F tile 256×256（524288 字节）与每设备身份绑定；单 tile 每次新候选，不覆盖旧纹理，上限 2048 stamp，f32 寄存器按输入顺序 accumulate，到笔画末尾仅一次 quantize 写新 texture。finish 等指定 GPU submission fence，paint/finish 不做像素 map；独立验证路径显式 readback。此轮尚未接文档 sequencer、实际 GPU residency/预算、长笔画分桶/多批合并或 Win32 surface；不能把离屏结果冒充生产性能。
- 真实 RTX 5090 / DX12：跨 2×2 tile 的 24 个固定 stamp 与第二笔对照，RGBA16F 对独立 CPU premultiplied 参考共比对 2,097,152 个通道值，覆盖 6,827 像素，最大绝对误差 0.00065917（预设阈值 0.001），旧 base 不变、两笔一致，超 2048/空列表拒绝。本测试不是实体数位板或真实 Present，也未测高负载 P95/P99。证据 `artifacts/v2/native-slint/gpu-tile-proof-20270101-055408/{hardware.txt,build-audit.json,gpu-features.txt}`。复验 `cargo run --offline --locked -p sutu-native-host --features gpu-runtime -- --gpu-tile-probe`。
- 默认 workspace 58 项通过，GPU crate 和 host 各严格 Clippy 通过；`native-build-audit.mjs --gpu --panel` 通过依赖边界，但共享 target 累计 3238.9 MiB > 2048 MiB 软阈值；含调试/Clippy/Slint/笔刷/首次 GPU 失败与重编缓存，锁 165 包并非实际默认编译量，无 release 数据。新 GitHub-hosted Windows cost workflow 用独立临时 target（不在用户电脑产生第二套 target）测同 profile 的 core/GPU host release 字节、冷/热 build、Cargo timings、feature graph、cache 大小，以及独立 Slint panel 原型 release；不是最终安装包。此项 CI 结果待确认，不抬高预算或清已有缓存。此前 panel CI 仅 audit 因缺 autocfg 冷缓存失败，f9bc2a9e 修复按锁预热完整默认树，Windows panel 53096283472 已通过。
- 下一步：复用 CPU 引擎的 ticket、device generation 与版本校验，使 GPU tile handle 成为 GPU 文档根的权威引用（保留 CPU 测试/降级参考），接入 stamp planner 和有界工作队列，确保全笔发布不发生部分可见、失败候选不污染历史；随后验证撤销/重做与实际显示，不在 UI 线程 wait/readback。
## 第六轮 · GPU 文档根与事务（Windows RTX 5090）

- `Engine<TileData>` 泛化不可变 tile 内容，原 CPU 入口不变，GPU 文档用 `Arc` GPU handle 作根引用；共享同一 request ticket、版本、设备代次、队列、历史、保存屏障与失败规则，不复制 sequencer。拒绝不同 GPU 设备的混合根、错位 tile、过期结果；GPU device lost owner event 冻结文档写入、撤销重做、未完成/已就绪保存，待独立恢复。CPU 参考行为保持。
- GPU 计划复用 CPU 的逐点整数轨迹（不合并不同采样），按原顺序分 tile，剪裁画布边界，提前拒绝超 work、tile、stamp 和逻辑 resident handle 预算；单 tile 0.5 MiB，默认 128 句柄即 64 MiB 的逻辑计数，包含在途、根和历史共享句柄，非驱动实际显存预算。每个 tile 候选 fence 完成后作为整笔结果送给原 sequencer，禁止部分发布；没有热路径 map/readback。当前朴素 kernel 每 stamp 扫 tile，长负载故意保守失败，后续需分桶与 32F 长笔触精算；不能承诺吞吐。
- `cargo run --offline --locked -p sutu-native-host --features gpu-runtime -- --gpu-document-probe` 真硬件通过：520×260 非对齐画布，共 540800 RGBA8 字节，与 CPU 不透明笔触逐字节一致；旧根不变、乱序重算、保存屏障、撤销/重做、零压无历史、过预算不分配/发布、resident 句柄预算释放、注入 device-loss 后拒绝写入。上一轮 2,097,152 通道浮点误差复验也通过。默认 workspace 61 项测试通过，三项新增设备 tile 契约跨平台回归；core/GPU/host strict Clippy 与构建 audit 通过。证据 `artifacts/v2/native-slint/gpu-document-proof-20270101-060506/`。实际 pen、Present、驱动真实重置，以及 GPU 生产 host 输入显示、持久化恢复尚未测。
- 可证明零压力/零 alpha 无改动不会进入历史；非空但最终像素不变时 GPU handle identity 不能判等，需 GPU dirty metadata 机制而不是热路径读回像素。此项是后续生产行为一致性门禁。当前 save barrier 只保存 GPU 不可变根引用，未写正式 .sutu/PSD 文件，不允许 GPU-only lost 内容覆盖用户文件。

### 可重复构建成本基线（569ddec0）

[GitHub Hosted Windows CI 53097207830](https://github.com/LiuYangArt/sutu/actions/runs/53097207830) 通过并成功上传 feature graph、Cargo timings、summary。实际锁定同一 job rustc/cargo 1.101.0、x86_64-pc-windows-msvc，host core/GPU 用根相同 release profile、panel 使用独立 release profile。冷耗时指独立空 compilation target，registry 可预热：

| 诊断原型 | Release exe | 冷构建 | 热构建 | 独立 release target 缓存 |
|---|---:|---:|---:|---:|
| CPU host | 468,992 B (0.45 MiB) | 17.07 s | 0.105 s | 101.84 MiB |
| GPU host（DX12） | 4,434,944 B (4.23 MiB) | 84.65 s | 0.166 s | 334.13 MiB |
| Slint panel 软件路径 | 5,848,064 B (5.58 MiB) | 150.22 s | 1.679 s | 1067.60 MiB |

数据存档 [native-gpu-build-cost-baseline.json](native-gpu-build-cost-baseline.json)。这是原型的可执行文件（不是安装包、最终产品或进程内存）；Windows 实际 UI native-window 特性未启用。默认 core 无 wgpu；面板不链接 engine/host。用户本机累计 target 3359.3 MiB，超软阈值但与干净 release 结果并非同一指标。首次成本已可复验，后续成本 workflow 手动在依赖/特性发生显著变化时运行，常规 CI Windows 显式检查 GPU 与审计，不重复所有 release 测量，不清用户本机缓存。
## 第七轮 · V3 宿主异步 GPU worker（Windows RTX 5090）

- `HostSession<TileData>` 复用原 V3 入站、冻结笔刷、版本化面板租约/状态/历史；输入 consumer 仅 admit 结束的笔画，owner 有界队列中一次只 dispatch 一个 immutable Job，GPU worker 单独拥有 device/queue，通过有界通道返回整个候选；owner complete 时确认唯一在途 ticket，旧/重复结果不能夺取新任务。输入不 wait GPU；画布线程不做 readback。CPU `input` 同步方法仅为已有参考与显式 fallback。worker 断连/设备 lost 进入 owner fence 与 GPU 文档冻结，禁止冒用旧笔输入。
- `cargo run --offline --locked -p sutu-native-host --features gpu-runtime -- --gpu-host-probe` 在 RTX 5090 通过：V3 合成笔画两笔，第一笔在途时仍收第二笔；面板换租约/旧 panel 拒绝、忙态 Undo 拒绝，完成后 GPU 与 CPU 540800 字节完全一致，撤销重做恢复相同结果。显式 cold 验证 readback 走 worker，不进面板/输入接口。证据 `artifacts/v2/native-slint/gpu-host-proof-20270101-061251`。当前仍是合成 V3 入站、轮询 proof harness，非实体笔或真正窗口（未测实际 Present/笔压/延迟），下一步 OS pointer history→V3、原生 GPU surface 和 event-driven 消息泵，不把此探针当成可实际绘画产品。
- 默认 workspace 原有 61 项回归通过，新增 host 异步 owner 测试（host 合计 8 项）通过，core + GPU/host strict Clippy、构建审计通过。root lock 不变 165，累计 target 3427.9 MiB（仍超软预算）；已记录独立 release 基线，暂无新增依赖。UI HTML Draft 03 保留原 Photoshop 曲线算法与拖出删除；现有 `pnpm verify:standard` 本机通过，2269 passed / 1 skipped / 8 todo，旧生产源码未修改。
## 后续色彩功能边界

色盘模型增强 [#255](https://github.com/LiuYangArt/sutu/issues/255) 为独立 P3，不影响默认 HSV 或工作色彩空间。颜料混合 [#256](https://github.com/LiuYangArt/sutu/issues/256) 在笔刷配方、GPU 混色 kernel 与 Class C 携色反馈处预留，保持图层合成/普通 RGBA16F 文档不变；[候选与接口设计](native-pigment-mixing.md)。

## 第八轮 · Windows Ink 历史适配与事件唤醒

- Window-owning `PointerHistory` 立即拷贝完整 `GetPointerPenInfoHistory`，数量不一致明确报错；先反转再完整记录去重，生成 `PointerBatch`（原始 screen/raw 坐标、设备/指针、flags、pressure mask、tilt/rotation、双时钟及 epoch）。`PointerAdapter` 在捕获后 consumer 将同一身份的最新原生 Down/Move/Up 转成 V3，原生 pressure 为 0–1024（见 [Microsoft POINTER_PEN_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-pointer_pen_info)），0 合法；真实 contact 缺压力不伪造，Up/Hover 缺压力保留 None，实际橡皮擦/反笔暂拒绝而非画出普通笔。QPC sample 时间优先，dwTime fallback 用采集时刻的 tick/QPC 校准；经微秒同值单调修正计数，不声称 driver timestamp 或真实延迟。
- 捕获错误、focus/DPI/capture change、队列溢出推进 epoch。`PointerOwner` 统一 fence `HostSession` 和适配器；旧 epoch、缺 Down/Up、取消、跨设备、时钟异常不连接中断笔画。Fence 后历史 UPDATE 中的旧 Down/Move 无法开启新笔，必须新 WM_POINTERDOWN。原生窗口 callback 仅拷贝并 try_send，不读文档/等待 GPU；owner 接收 GPU worker 的私有 PostMessageW 唤醒（无轮询）。探针使用 message-only HWND，超时 watchdog 保证退出，不打开可见窗口或注入 OS 笔事件。
- RTX 5090 + 真实 Win32 `GetMessageW/DispatchMessageW/PostMessageW` 消息泵：`cargo run --offline --locked -p sutu-native-host --features gpu-runtime -- --hidden-gpu-wake-probe` 使用 8 个去重 raw-history fixture、两笔有序提交、2 个实际完成消息，GPU/CPU 540800 RGBA8 字节一致。Windows host 17 测试（12 unit/5 integration），新增 9 项覆盖历史、时钟、pressure、epoch、缺失边和溢出；默认 workspace 71 项通过。默认与 GPU host/worker strict Clippy 及审计通过，root lock 165，累计 target 3508.1 MiB。证据 `artifacts/v2/native-slint/native-wake-proof-20270101-062832`；测试源码已拆到独立文件。实际硬件 WM_POINTER/WinTab 采样、数位板 DPI/倾角、同窗、GPU surface/Present 仍未测；下一步 GPU 原生合成面与显式 swap chain 连接，不将 message-only probe 计作实际显示。
## 第九轮 · 不可变 GPU 根的离屏显示参考

- 原生 GPU 的 `DisplayRenderer` 只编码已经发布的 `Snapshot<GpuTile>`，匹配 owner 设定的文档/版本门禁，拒绝旧文档与旧 revision、foreign device；根据 viewport/zoom 裁剪瓦片，直接从纹理采样、预乘 alpha 混合，显示编码无像素回读。单层最近点采样只是首个显示纵向，尚无窗口 surface、实时笔触预览、ICC 或最终采样策略；readback 仅用于明确的冷验证，16 MiB 上限。
- RTX 5090 DX12 `--gpu-document-probe`：520×260 RGBA8 离屏绘制 540800 字节完全一致；2x zoom 裁剪 2048 字节完全一致，4 瓦片裁到 1；空文档、不同文档/过期 revision 拒绝通过；半透明笔刷在白底合成 113 个部分透明像素，最大量化通道误差 0（预设允许 2）。默认 workspace 71 项、严格 CPU/GPU Clippy（测试代码 lint 修正后）、依赖审计通过。证据 `artifacts/v2/native-slint/display-proof-20270101-143429`。锁文件不变 165，累计 target 3519.8 MiB。实体数位板与实际 Present 未测；接下来真实 drawable HWND 上的 swap chain 和异步实时预览。

## 第十轮 · 隐藏 drawable HWND + DX12 swap chain（真实调用，非屏幕验收）

- `SurfaceOutput` 在实际 HWND 上选择 compatible adapter，与绘画使用同一个 Executor/device/queue；只选择 DX12 + SDR unorm + FIFO + opaque surface，使用已发布根的显示编码直接采样 RGBA16F 瓦片，调用 `Queue::submit/present`，不把画布像素拷回 CPU。Resize 只重新配置 surface（不是文档/GPU 设备）；任一维为 0 暂停 acquire，超限拒绝，Outdated/Suboptimal 下次重配置，Occluded/Timeout 明确跳过，Lost 显式要求重建 surface/设备失效另走恢复。当前诊断在隐藏普通 WS_POPUP HWND 上不激活、不展示，不与用户工作焦点冲突。
- `cargo run --offline --locked -p sutu-native-host --features gpu-runtime -- --hidden-surface-probe` 在 RTX 5090 创建 Bgra8Unorm swap chain，520×260 与实际 resize 320×200 均 acquire 成功、4 瓦片 draw + Queue::present 调用完成（非物理 Present 时间）。zero extent 暂停、超限拒绝、旧 root 拒绝，窗口保持不可见，前后已发布 RGBA8 540800 字节完全一致。GPU document 与隐藏 Win32 wake 原探针通过；默认 workspace 71 项、CPU/GPU strict Clippy、依赖审计通过。证据 `artifacts/v2/native-slint/surface-proof-20270101-144725`。root lock 165，无新增依赖；target 3493.9 MiB（累积缓存）。还未接入同一消息泵的 GPU worker，实时笔触预览也未接；真实笔/显示器 Present 仍未测。下一步异步预览独立根与输入 owner/worker/surface 连接，不在 UI owner 阻塞 swap chain。

## 第十一轮 · 不可发布的实时笔触前缀与异步预览槽

- `PreviewWork` 由当前已发布快照、输入 owner 的冻结笔刷/前缀创建，携带 document/revision/generation/stroke/sequence；无 transaction ticket、无 Candidate 构造或发布能力。GPU `PreviewFrame` 仅含显示用的替换瓦片，复用正式笔刷计划，合成时替换对应旧 tile 而非二次混色；独立 owner key 与根版本校验过期结果。Up、Fence、设备失效、前驱发布/版本变化作废旧前缀；对文档/历史/保存无副作用。当前为全前缀有预算的参考，尚未做高频增量采样/分批或多笔预测生效顺序；不得把独立预览当权威像素。
- `GpuWorker` 两个有界槽（一次 edit + 一次 preview），各自结果最多 1 个、共用真实 GPU worker 和消息唤醒，不等待 UI/笔输入，禁止同一类重复派发；预览繁忙时仍可提交正式笔触，旧前缀由 owner 拒绝。显式 cold readback 只有 drain 后允许。
- RTX 5090 `--gpu-document-probe`：已发布红色 A 的半透明蓝色 B 前缀在 Up/提交之前离屏可见，取消精确恢复基础像素，最终按相同 prefix 正式提交后显示 540800 字节完全一致，旧 seq/旧根拒绝，权威历史不提前变化。真实 Win32 `--hidden-gpu-wake-probe` 8 个去重 raw-history 样本、4 个实际 wake，第一前缀 held 被接受、第二前缀 Up 后拒绝，正式 GPU/CPU 540800 字节完全一致。GPU host、hidden surface 原探针均通过。新增 HostSession 2 项回归（冻结笔刷、Up/Cancel、前序发布）后默认 workspace 73 项通过；CPU/GPU strict Clippy、依赖审计通过，root lock 165，累计 target 3535.2 MiB。证据 `artifacts/v2/native-slint/preview-proof-20270101-145205`。
- **尚未完成**：上述实际消息泵仅计算/接受 preview，尚未把其 frame 交给同一 worker 的 drawable HWND swap chain。下一轮整合窗口/worker/显示，保证 owner 在 surface 首次配置和关闭时继续 pump，避免 DXGI 同步窗口消息死锁；给 owner 合并最新预览请求、防止迟帧重现、支持待精算笔的显示顺序与实际帧率。实体笔压力/倾角、物理 Present 及真实实时手感未测。之后存储恢复与 UI 纵向。

## 第十二轮 · 版本化画布 geometry（Dock 仅留接口）

- 宿主 `CanvasGeometry` 由同一不可变 placement（物理屏幕原点、drawable 物理尺寸、document 局部原点、逻辑 zoom、DPI scale）派生输入逆变换及 GPU 局部绘制参数；完全相同的 placement 不增版本，不误取消持笔。不变的文档根可因布局变化使用新 geometry revision；GPU display/frame gate 与 hidden surface 都校验 document/revision/geometry_revision，拒绝旧布局帧。新 Down 的 canvas 物理命中区独立于文档范围，已有捕获仍由 owner 终止。当前真实 Win32 wake probe 已使用 geometry 产生 input Viewport；正式同窗 surface worker 接入时须由同一 owner snapshot 直接给 GPU 参数，而非独立重算。
- Host 确定性夹具：150% DPI × 2x 逻辑缩放（物理 scale 3），document top-left (40,20)，布局从屏幕物理 (150,90)→(390,90)；新 Down (211,121) 与 (451,121) 均落到 document (60,30)。相同布局不 fence；显式 fence 后旧 Move/Up、旧前缀被拒绝，原有已提交像素和 history 不变。独立 RTX 5090 GPU 离屏夹具使用相同文档 landmark 和渲染参数，唯一 1px 笔触正确投影为 3×3 物理像素（local (61,31) 命中）；旧 geometry 离屏/surface 请求拒绝；hidden surface resize 后权威像素 540800 字节不变。注意两端是同参数独立 fixture，不声称已跑真实 Dock、同窗 pen-to-present 或硬件 DPI 路径。
- 默认 workspace 75 项通过、CPU/GPU strict Clippy、依赖审计与 GPU document/hidden surface/Win32 wake 探针通过；证据 `artifacts/v2/native-slint/geometry-proof-20270101-150645`。root lock 165，无依赖增加；target 累积 3557 MiB。继续同窗 drawable HWND + worker 实时预览整合，真实笔与物理 Present 仍未测。

## 第十三轮 · drawable HWND 和同一 GPU worker 的异步预览到 swap chain

- 将先前独立 HWND surface 与 edit/preview worker 集合到同一 executor/device/queue；owner 异步 startup，由真实 Win32 私有消息唤醒，不同步等待 DXGI。FrameRequest 从同一 CanvasGeometry 派生物理几何，携带单调 display epoch 及 committed root 或经 owner 校验的 PreviewFrame。第三独立有界 display slot 不抢 edit/preview slot；递增 epoch 作废仍未提交的迟帧，worker 在 acquire 前及 encode 后/submit 前再校验，重复 epoch 拒绝。在途已提交帧不撤销；单 worker 保证新帧不会被晚到旧提交覆盖。无 live readback。关闭先断命令队列，窗口 owner 继续 pump 同步 DXGI 消息并待 worker 完全停止后销毁 HWND；独立隐藏诊断 watchdog 只退出自身探针进程。
- `--hidden-drawable-worker-probe` 在 RTX 5090 实际隐藏的普通 Win32 HWND 上连续重复通过：真实消息泵 startup、合成 raw-history 4 点，held stroke（尚未 Up、revision/history 仍为 0）预览 2 瓦片已经调用 Queue::present；Up 后权威根提交一次、2 瓦片结果呈送；实际 resize 520×260→320×200 和 geometry 变换仍 2 瓦片呈送，旧 epoch 直接拒绝，最终 CPU/GPU 540800 RGBA8 字节完全一致，隐藏窗口正常停止。证据 `artifacts/v2/native-slint/drawable-worker-proof-20270101-151835`。原 GPU doc、单独 surface、消息 wake、GPU host probe 及默认 workspace 75 项、CPU/GPU strict Clippy、依赖审计通过，lock 165，累积 target 3568.4 MiB。43f95f87 上两项 hosted CI 成功。
- 这是已连通的**隐藏 swap-chain 调用**和合成输入，不是屏幕实际 Present 或真笔/延迟验收。仍需多笔活动与排队中预览顺序、连续事件最新帧合并/增量工作预算、窗口产品垂直切片；后续 SQLite 持久化、原生 UI，不能现在替换旧主线。

## 第十四轮 · 排队笔触预览顺序与连续前缀推进

- `PreviewWork` 在唯一已提交根上按引擎队列顺序引用 pending human strokes，再附活动前缀；预览身份包括 queue 首/尾/数量（首尾退队、不改 revision 的失败/NoChange 或取消也作废）、generation/active/stroke/start sequence/current sequence。Up 退役 active key 但保留未发布笔触的独立显示工作，不提前进历史。排队外部变更不预测；最多 4 笔/总点数和 GPU 总工作预算有界，超限明确报错，不静默漏掉笔。GPU preview overlay 逐笔复用正式算法、前一笔替换瓦片作为下一笔输入，每笔保持同一 RGBA16F 量化；最终独立瓦片集合仅进入显示，不可发布。
- LivePreviewGate 接受同 root/pending/session 中已完成且不倒退的 held prefix（即使更新点已到），随后合并当前最新前缀；旧 stroke、Up、Fence、迟到 prefix、前驱失败/发布不可复活。实际 hidden drawable probe 连续重复：先 Down 预览在 Move 已入站后仍正常呈送，再呈送最新 Move 前缀；A Up/精算在途仍接纳 B Down+Move，旧 A+B preview 在 A 发布后拒绝并从新根重建 B，B 未 Up 前已调用 Queue::present，两笔最终仅 2 个历史条目、去重 raw-history 8 点、CPU/GPU 540800 字节一致，resize/旧 frame gate 通过。独立半透明重叠 A+B 的 GPU 离屏 oracle：A 待发布+B 活动、A 发布后 B 重建、B Up 未提交的显示以及最终 A→B 发布 540800 字节完全一致；取消 B 保留 A，前驱失败同 revision 的 host 回归通过。
- 证据 `artifacts/v2/native-slint/ordered-preview-proof-20270101-152416`。GPU document、drawable/hidden surface、hidden wake、GPU host 均通过；默认 workspace 77 项、CPU/GPU strict Clippy、依赖审计通过，lock 165，累积 target 3578.1 MiB。仍是 bounded 全前缀算法及消息夹具验证，不是长笔高频增量性能、可见 Present、实笔或完整应用。下一阶段实用宿主调度/恢复持久化及 UI，保留性能与真实输入验收门禁。

## 第十五轮 · 原生独立 SQLite 恢复基线（冷路径）

- 复核原版 `src-tauri/src/workspace/{schema,sqlite_adapter,sutu_file,sutu_sessions,sutu_tiles}.rs`：既有 checkpoint/head、SQLite WAL 事务和瓦片是资产，旧 schema/应用身份和文件兼容不直接冒充原生实现。新 `sutu-native-storage/recovery` 只针对独立内部 SUTR SQLite 数据库（application_id、schema version 1），拒绝其他 DB/旧 .sutu，不替换现有路径；仍待旧文件只读导入迁移/完整图层与高位深兼容专项。独占 writer（第二 writer 显式拒绝）、WAL + synchronous FULL、短 busy timeout、LZ4 + SHA256、固定 tile/边缘 padding 与 count/byte 预算。支持完整 checkpoint CAS（新 revision 单调，允许有独立完整根的首/后 checkpoint）和连续 base→base+1 delta（插入/更新/删除 + recoverable head 在同一个事务）；过期/跳版本/错误文档/格式/损坏拒绝，非真实可恢复结果不推进 head。
- 精确 payload 区分 ReferenceRgba8 与 GpuRgba16fPremultiplied；CPU 稀疏根恢复用新文档身份保留持久化 revision，明确拒绝把 F16 当 RGBA8 重开。**当前 GPU F16 数据库用的是精确 byte fixture**，尚未连接真实 GPU texel 捕获/恢复设备，不能对 GPU 文档标记可恢复；后续从已发布 root 的显式冷路径独立获取 F16 tile bits，分批且不阻塞绘画，再用新 GPU 设备恢复并逐 texel 对照。实时绘画不做回读。
- Windows 本机 recovery feature 6 个单测（其中 crash 子进程入口也计入；真实子进程在 tile update 与 head update 之间退出 73，无析构，重开精确恢复旧版本并成功重试），同时 ORA 1 项通过。实际 CPU 跨瓦片笔触→undo/redo delta 重开 540800 字节一致；精确 F16 fixture 插入删除、rollback、旧 revision 重试拒绝、writer 冲突、坏 hash、legacy 文件字节不改、坏 padding/跳版本均通过。异常退出是进程故障，不声称真实断电。默认 workspace 77 项、严格 default/GPU/recovery Clippy、hidden drawable、依赖审计、现版 pnpm verify:standard 2269 passed/1 skipped/8 todo 均通过。证据 `artifacts/v2/native-slint/sqlite-proof-20270101-153803`。新增 Windows/macOS hosted recovery feature 检查，待 CI 运行。
- 只启用 recovery feature 引入旧宿主已锁定 rusqlite 0.31.0 bundled、sha2 0.10.9；使用旧 lock 中 ahash/cc/find-msvc-tools/pkg-config 和 libc 版本，未更改原有包的版本，root lock 165→177（12 包）。审计确认默认不链接 rusqlite/libsqlite3-sys，GPU feature 仍仅 DX12/std/WGSL，面板独立。Windows 本机 feature check（含已缓存依赖但 SQLite C 编译）12.58s；target 累计 3753.5 MiB（含试编缓存，不是安装包/发布产物，也不清理用户缓存）。待实际 host 接入 recovery feature 时在 hosted 独立成本 job 比较冷/热和 exe 字节；孤立库的 rlib 大小不冒充产品体积。

## 第十六轮 · RTX 5090 真 RGBA16F 冷恢复与设备重开

- `gpu-recovery` / `recovery-runtime` 显式可选 feature：未发布预览不能进入此接口，冷诊断只接收已发布 `Snapshot<GpuTile>`，按预算取得原始 RGBA16F little-endian texel bits（无 RGBA8 量化），SUTR SQLite checkpoint/delta；重开经完整 LZ4+SHA256/边缘/格式验证，向新 GPU device 的 fresh private COPY_DST tile 写入 exact bits，fence 后组成带耐久 revision 的新 document identity，禁止把旧 doc/旧设备 tile 当新会话。恢复不伪造撤销历史，旧 ticket 明确过期；GPU paint 实时路径不调用这些冷诊断。
- 两轮 `--gpu-recovery-probe` 在实际 RTX 5090 上通过：半透明 4 块跨边界 GPU 瓦片、rev1 checkpoint+rev2 delta，重开后另建 DX12 device、doc7→doc8 / durable rev2，(2,097,152) raw bytes 全等；相同笔刷继续绘画到 rev3 原/新设备 F16 bits 全等、旧 ticket/foreign device 拒绝。2MB 同步冷捕获分别 34.394/47.608ms，checkpoint 5.954/5.994ms，delta 7.354/8.036ms，read 6.485/7.061ms，restore 3.087/2.994ms。本测试证明独立恢复链，不是实时或真实驱动重置。下一步逐 tile 非阻塞 staging、独立 storage worker、recoverable/committed/saved 回执，不能将上述同步捕获插入笔触热路径。
- 构建边界：GPU-only 仍无 SQLite，recovery-only 不链接 ORA/图像/PSD 共享格式栈（storage 将原 ORA 包装改为默认独立 feature，原业务源码内容未变）。组合 feature 仍固定 DX12/std/WGSL 和 rusqlite bundled/modern_sqlite，lock 177 未增加包；本机 target 累积 4212.7 MiB（不同 feature 组合缓存、不是 release 体积，保留原缓存），首次组合 feature check/编译 11.92/19.51s 后拆掉无关 ORA 特性。为 `native-gpu-build-cost.yml` 新增手动 recovery comparison，用 hosted 可丢弃的目标目录测同 toolchain 的 gpu vs gpu-recovery 冷/热 build + release exe 字节，不重复 panel/core、不加本机 target。证据 `artifacts/v2/native-slint/gpu-recovery-proof-20270101-154840`；77 default tests、6 recovery-only + recovery/ORA 7 项、CPU/GPU/组合/恢复 Clippy、hidden drawable、audit、2269 standard 通过；08ab0d11 两项 hosted CI 已通过。新增 Windows CI 检查 gpu-recovery 组合。

## 第十七轮 · 异步 GPU 冷 staging, 独立 SQLite writer 与版本回执

- GPU worker 新增与 edit/preview/frame 独立的单 recovery capture 槽。只引用不可变已发布根，空闲命令队列 tick 每次至多发起或收取 1 块 512KiB staging；用 map_async + 非阻塞 Poll，不做同步 GPU wait；若交互命令到达立即优先消费，低 resident 余量/失效/超限明确停止捕获，不出虚假完整 image。真实 F16 async staging 与阻塞式诊断冷读取逐字节一致。持久化另有 SQLite worker，仅保留持久版本 SHA256 tile 小索引，变化的新 raw tile 直接移进 delta，不缓存整幅上一根或复制 delta；单请求/回执，连续版本 append，否则完整 snapshot CAS。只有 COMMIT success 的同文档/指定版本 receipt 才确认 durable。
- 新 Durability owner 状态区分 committed/recoverable/saved、pending 请求和目标代次：迟来的 rev1 回执在 committed rev2 时只确认 recoverable1，失败/错版本不移进 durable，换目标/文档旧回执拒绝。save target 回执独立（本轮尚未接真正目标文件保存）；退出必须通过实际窗口 pump 与 worker 关闭协调后续实现。
- RTX 5090 `--gpu-recovery-worker-probe` 两轮：rev1 冷捕获已请求期间能派发并完成 rev2 正式笔触，GPU edit completion 1.612/2.066ms（合成诊断，非输入/Present 延迟）；rev1 snapshot 异步捕获 137.813/131.488ms（idle staging，非实时）、首次 SQLite 7.885/8.779ms。回执先到 durable1/committed2 仍有风险，随后 durable2 而 saved 仍 None。重开 4 个 GPU F16 tile 的 2,097,152 bytes 完全一致，原 cold probe 验证 async staging/阻塞冷采样 raw bits 精确相同，新 GPU restore 和继续笔触仍相同。证据 `artifacts/v2/native-slint/async-recovery-proof-20270101-155632`。
- 默认 workspace 79 项、独立 recovery 7 单测（含独立子进程 crash 注入）+ ORA 1 项、CPU/GPU/recovery/gpu-recovery strict Clippy、同窗 hidden drawable、build audit 通过。lock 177 无新包，累计 target 4387.3MiB（多 feature 调试缓存，非 release）。已从 b2e51cdf 启动 hosted GPU/恢复 release 对照 job 53109237712，待实际数据。接下来将已验证的 owner、worker、previews 与回执调度接入可运行原生窗口和 UI，不把诊断状态机当产品；真实笔/可见 Present、長笔性能及完整文件/图层仍未测。

## 第十八轮 · 可复用窗口 owner 与恢复协调

- 将原来分散在隐藏验证状态机中的操作调度提取为 Windows LiveCanvas / LiveDisplay：owner 独占文档、PointerOwner、几何与 durability，GPU worker 独占设备；精确 edit 优先，preview/frame 使用独立有界槽、版本化场景和最新帧合并，已完成的同一前缀单调呈送；geometry fence、undo/redo 和前序发布会使迟归帧失效。面板只通过 owner 下达命令，不直接接管画布输入。
- LiveRecovery 在无 held contact 或未决编辑时请求不可变已提交根，后台 staging / SQLite writer 独立；已开始的冷捕获不会阻塞随后绘画。仅匹配 token 的 durable 回执推进 recoverable 指标，失败出明确 warning，不伪造保存；此轮仅创建独立内部恢复文件，已有文件恢复后接续写入和普通 Save 还没接到可见产品。
- RTX 5090 实际隐藏 HWND 两轮集成 recovery probe 和独立 owner probe：8 个 synthetic raw 点，A/B 两笔 held preview 的最新前缀均在 Up 前提交，geometry epoch 2，Undo/Redo 到 rev4，最终 GPU/CPU 540800 bytes 精确一致；SQLite 最终 committed4 / recoverable4 / saved None，重开读取真实 F16 4 tiles 2097152 raw bytes。独占冷诊断读回须在恢复捕获槽空闲时执行（首轮验证曾触发其明确拒绝；修正 probe 等待后通过，未放松运行时规则）。独立异步 worker 回归仍验证 rev1 capture 期间 dispatch 和完成 rev2，cold raw bits 与同步诊断及新 GPU 恢复完全一致。证据目录 artifacts/v2/native-slint/live-owner-proof-20270101-160418。
- Hosted release 构建成本：GitHub Actions run 53109237712 成功，提交 b2e51cdf，同 Windows runner/rustc 1.101.0、同 release profile、各自全新 compilation target（registry cache 可已热）。GPU-only cold 98.022s / warm 164.8ms / exe 5,170,176 B (4.93 MiB)，GPU+recovery cold 115.367s / warm 209.0ms / exe 6,908,928 B (6.59 MiB)。SQLite 恢复组合成本 +1,738,752 B (+1.66 MiB, +33.6%)、cold +17.344s、target cache +56.9 MiB。原始摘要 native-gpu-recovery-build-cost-baseline.json 归档，CI [run 53109237712](https://github.com/LiuYangArt/sutu/actions/runs/53109237712)。这是可比 host exe 和独立 build cache，不是完整安装包、working set 或绘画延迟。旧 4.23 MiB GPU 基准覆盖更少功能，不直接相减。继续保持 recovery 特性可选，不将 Slint、SQLite、图像/格式依赖无条件拉入绘画热路径。
- 尚无真实数位板、可见屏幕 Present 或完整原生编辑器证据。下一步把同一 owner 接入用户可见的原生窗口、可安全关闭的生命周期和输入源，再接面板/UI 与目标文件保存。不把隐藏窗口自动化当成人工验收。

## 第十九轮 · 首个可运行 Win32 原生画布入口和关闭恢复合同

- 新的可执行入口 `sutu-native-host --native-paint <new-internal-recovery-file>`（显式 `gpu-recovery` feature），只接收新内部恢复路径，现有文件拒绝且底层 create_new；仅新建的固定单层 1024×768 原型，不是完整 Sutu 文件编辑器。真实 Win32 顶层 HWND、Per Monitor V2 DPI、当前物理 client origin/extent 和唯一 CanvasGeometry；WndProc 只复制消息时有效的 raw history 及通知 owner，GPU async startup/shutdown 期间持续 pump。WM_POINTER 统一笔/鼠标入口，EnableMouseInPointer 将左键鼠标映射为满强度无硬件压感，忽略兼容 WM_MOUSE* 而不是同时消费；右键不产生一笔。窗口尺寸/位置/DPI/focus/capture change、队列 overflow 与输入异常均 fence，重复 geometry 不作无故失效。实际 WinTab/Wacom 手感与可见 Present 仍未测。
- CloseGuard 单一 close intent，冻结新输入并 fence 未完成活动前缀但保留已接收 Up 的正式 edit job；等待决策的最终 committed revision，未编辑新文档/已打开目标无需因为 receipt=None 而提示，失败的最后 edit 不能当作 clean。迟到 rev1 recovery 不能标记 rev2 saved 或放行；明确用户选择 Keep Recovery and Exit（不是普通 Save），匹配 rev2 receipt 才关窗。SQLite 写失败 Retry/Cancel 的 owner 状态与实际已入画两笔/历史 2 条夹具经过测试；Cancel 恢复输入，原文档保持。最终 GPU 与 SQLite worker 停止并完成 Win32 pump 后才 DestroyWindow；运行时故障冻结输入、明确提醒并只在明确确认后退出，保留已落盘 checkpoint。已断开的 writer 不伪装可重试；另选安全恢复目标/实际文件 Save 尚未接入。此处 Enter/Esc/title 是可运行 prototype，正式 Slint overlay 后续替换。
- 证据 `artifacts/v2/native-slint/native-window-proof-20270101-171709`：同一应用入口的 `--hidden-native-window-probe` 不显示窗口、不注入系统鼠标或 pen；合成笔触 A，WM_CLOSE 两次、Cancel、真实 resize fence、笔触 B、WM_CLOSE 两次、Keep Recovery。多次通过 rev2/undo2/saved=None、GPU/SQLite 安全停机后读出 rev2 原始 F16 1 tile 524288 bytes。独立 fixture 确认 rev1 receipt pending、最后 Up 在途、rev2 失败、Cancel 后有效 Down、Retry 精确 rev2、错误文档/late revision 拒绝、未编辑/已保存快关、失败 edit 不假装 clean。独立 mouse 两键测试通过；此前 live owner 和恢复 probe 仍通过 540800 RGBA8 bytes 与 2097152 F16 bytes。
- 84 default workspace tests、7 recovery + 1 ORA、default/GPU/gpu-recovery strict Clippy、构建 audit 通过；已有 lock 177 无新包，仅 windows SDK 增加 HiDpi feature。累积 target 4426 MiB（编译缓存，非产物，不清旧缓存）。未在用户桌面启动可见入口、未用真实数位板、未测屏幕 Present。下一步实际 Slint 面板命令/组件连接、用户指定文件保存/重开和文档兼容，不能把内部恢复当成产品 Save。

## 第二十轮 · 独立 Slint 实时控制进程接入原生窗口

- `--native-paint <new-recovery-path> --panel <sutu-native-panel.exe> [--dev-mode]` 可启动实际 native-window 软件 Slint 面板（需显式构建该既有 feature），Canvas/GPU/SQLite 仍由独立 Win32 owner 管理。面板 manager 后台启动自己拥有的子进程，reader/writer 私有 NDJSON 管道，4KiB frame、入站8/出站16，owner 每 wake 至多8条；状态只在变更时发送，队列满时保留最新状态待 writer wake 再发布，丢不起的命令回执则明确断开面板而不是伪造成功。子进程关闭/故障不销毁文档，正常退出关闭管道、pump GPU/SQLite 与 panel teardown，限时仅终止自己启动的面板。
- `PanelUpdate::State` 推送权威 document/lease/revision/config/undo/redo/drawing/accepting，`Reply` 标请求 ID。UI 仅一个 pending 命令、不跨进程共享像素或引擎；Slint event loop 的邻接状态合并到有界16项队列，仅一个 planned wake，不丢命令回执；拒绝回退或异文档状态，旧回执不倒退 UI。宿主仍唯一写者，单 lease 单调 request ID，保留最近1024个 replay，淘汰的旧 ID 拒绝而不是再次执行，2050 个命令之后仍可使用；关闭期间拒绝 Busy 也记录幂等回执，Cancel 后不会重放变成新修改。
- 实际二进制 native-window feature 本机 check、build、strict Clippy 成功，在用户桌面未启动可见窗口。相同 app 入口 `--hidden-native-panel-window-probe <exe>` 多轮通过：软件 offscreen Slint peer 实际控件 +8 及 slider 100，GPU owner 据消息变更 brush config；同一 HWND 两笔、两次重复 close + Cancel、resize fence、最终 rev2/undo2，peer 收到最终权威状态并在 pipe EOF 正常退出，最终 SQLite reopen F16 tile 524288 bytes，saved None；独立旧 live recovery probe 仍精确 540800 RGBA8/2097152 F16 bytes。实际 native-window exe 也跑相同 offscreen gallery 与 live peer，未验证可见窗口/数位板/Present。证据 `artifacts/v2/native-slint/live-panel-proof-20270101-173204`。
- 原生 Dev Mode 面板入口引用同一 Slint `ElementGallery`，打开独立 gallery 假数据窗口，不传工作文档命令。当前仅独立面板和 Dev 入口，不宣称完整菜单、Dock、多窗口集成或其余工具迁移。原有两进程替换 proof 仍通过，B 重编 2473.9ms、host SHA/mtime 不变；实际运行中一键替换 UI 仍待接线。
- 构建纪律：default/原生 window panel 的正常依赖图均无引擎/旧宿主；existing root lock177/panel lock524 无包新增/升级，native-window feature 是已锁定的 winit/software backend，debug exe 20,788,224 B 不是发布产物；累计 target 5375.3 MiB 是组合调试缓存，可见面板新增编译属必要，禁止清用户原缓存。Hosted lint 纳入 native-window；手动成本对照新增 panel vs panel-native，同工具链、同 profile 和独立 hosted target，取得 release exe/冷暖 build 增量后归档。86 workspace tests、7 recovery+1 ORA、独立 Slint inbox 1 test、strict default/GPU/gpu-recovery/default & native-window panel Clippy、面板隔离、audit 与 2269 standard/1 skip/8 todo 通过。
- 接下来优先目标文件 Save/打开：v2.3 §6.3 明确 PSD 日常主格式，必须保留可编辑图层、原件外部变化/未知数据/位深保护，不能把原生内部 recovery 或 8bit 兼容 export 当已保存。先复用已有 shared PSD overwrite guard 并做生成文档/字节与路径合同；新 GPU root 只能显式 cold staging，独立文件 worker 回执版本与目标代次，未支持语义禁止静默扁平和降位深。并继续 Slint UI 组件/Dock 与真实应用交互，不催用户验收。

## 第二十一轮 · PSD 兼容副本的明确冷路径与原件保护

- 严格按 v2.3 §6.3，PSD 是原生版日常目标文件方向，真正 Save 必须检查旧文件语义、图层、位深和外部变化。当前只允许单层 SDR RGBA8 **新兼容副本**，并不把 GPU F16 精确 root、旧 .sutu、PSD 原件或用户 Save 混为一谈。新增独立 `sutu-native-storage/psd` feature 复用现有共享 PSD byte codec 和 ORA one-layer 项目描述，无 SQLite/GPU/旧宿主依赖，也无新 lock 包。解析仅用于自己刚生成的 PSD bytes 验证，不宣称已支持用户任意 PSD 导入。
- 写入前按字节预算编码并复读真实 PSD 结构：单可编辑 raster layer、尺寸/语义与所有像素（含 alpha）一致。共享读取器会裁剪稀疏层、将全空层表示为 1×1 透明像素，验证按坐标重建完整输入等价（发现首个验证错误后修正了该边界，不放宽像素断言）。同目录唯一 create_new staging + sync_all + hard_link 原子 no-replace 发布；如果已有文件、外部进程抢先创建或卷不支持 hard link，则明确拒绝，不降级覆盖。成功发布后若 staging 名称清理失败，返回已成功副本的真实 receipt 与 retained staging 路径，而不伪造写入失败。单独测试空/稀疏、透明度、预算、预存文件与实际碰撞链接，原字节保持。
- `sutu-native-gpu::compatibility_rgba8` 只处理明确已捕获的 F16 premultiplied image，验证边缘/尺寸/预算并用有界分配反预乘、转 8-bit SDR；NaN/超 SDR/无 alpha 色值/非法负色明确拒绝，不隐式压 HDR。真实 RTX 5090 recovery probe 上 rev2 的 540800 RGBA8 bytes 与独立 GPU readback 完全相等，原 F16 2,097,152 raw bytes 仍精确 SQLite 和 fresh device restore。转换输出仅为兼容副本输入，不能设置 saved、不能取代 exact recovery。1 项 GPU pure math test（Alpha、HDR、NaN、负值、预算）通过。
- 本机86 default tests、8 recovery+PSD / 1 ORA、PSD-only 1、GPU compat 1、strict workspace/PSD/GPU-recovery/host combo Clippy、依赖 audit、真实 GPU recovery probe 通过；CI 新增 PSD-only Windows/macOS 检查与 Windows GPU compat CPU fixture。证据 `artifacts/v2/native-slint/psd-compat-proof-20270101-173919`。root lock177 未增长；GPU test profile 必要的编译缓存增加至累计5782.5MiB，不是安装包，禁止自动清旧缓存；已有的 hosted panel release 对照继续运行。
- 下一步在同一 owner 的独立冷路径加入带唯一 request/document/revision 和显式目标路径回执的 PSD copy file worker，GPU async exact capture 期间允许新笔，旧 rev1 副本回执不能把当前 rev2 标记 saved；再逐步支持真正目标文件（PSD 开/同路径保护/层和位深能力；旧 .sutu 迁移，不能新造假兼容格式）与 Slint UI。此轮尚未接 GPU→文件自动 worker 或可见保存，未测真笔/Present。

### Hosted 可见 Slint 后端实际构建成本（d6059dd5）
GitHub [run 53120074425](https://github.com/LiuYangArt/sutu/actions/runs/53120074425) 已成功；原始 summary [native-panel-window-build-cost-baseline.json](native-panel-window-build-cost-baseline.json) 归档。Windows MSVC rustc 1.101.0、同 Slint release profile、各自 fresh compilation target（registry cache 可能已热）。软件离屏 panel cold 157.349s / warm 486.9ms / exe 6,121,984 B (5.84 MiB)，native-window winit/software cold 216.631s / warm 2079.2ms / exe 8,347,136 B (7.96 MiB)。可见后端增量 +2,225,152 B (+2.12 MiB, +36.3%)、cold +59.282s、独立 release target cache +173.0 MiB；默认 panel 和实际 native-window graph 均无画布引擎/旧宿主。两者是独立面板 release exe，不是完整应用安装包或 working set，且不与不同提交的 host 基准冒充同一发布构建。证据 artifacts/v2/native-slint/hosted-panel-native-build-cost-53120074425，后续无实质依赖变化不重复运行。

## 第二十二轮 · 同一原生窗口中的异步 PSD 兼容拷贝（非 Save）

- 可选 `gpu-psd-copy` 只将 shared PSD path 加入已启用精确 recovery 的 Windows host；默认 CPU/GPU/gpu-recovery 构建不链接格式图。唯一 GPU cold capture 槽由 owner 协调、全局单调 capture ID；恢复 token 和 copy token 各自独立 request/document/revision/target。恢复只 poll 自己的 Capture，copy 只 poll 自己的 Capture，忙槽不当失败也不窃取回执；明确 copy pin 当下 committed root，即使后续绘画或恢复到更晚 revision 也不改目标。GPU idle staging 不堵画布，独立有界 file worker 做 SDR 转换、校验与 atomic no-replace PSD 复制；异常断开仍消耗已拥有的 capture 收据、退出显式唤醒、所有 worker 收尾后销毁 HWND。兼容文件回执不触碰 committed/recoverable/saved。
- `--native-paint <new-recovery> [--panel <exe>] [--dev-mode] --export-copy <absolute-new.psd>` 原型支持明确指定的新 PSD 兼容路径，F8 仅为本原型触发（不是生产快捷键注册，正式菜单/文件选择器待接），不自动写、不覆盖。当前笔未结束时要求先完成笔触。退出前等待已接收 copy；标题明确显示 copied rev、非 Save、错误与 pending。旧路径正常关闭与 panel 不变。
- 真实 RTX 5090 同一隐藏 owner `--hidden-live-psd-copy-probe` 多次：A committed rev1、B held，pin rev1 提交 copy 后接纳 B Up/正式 rev2；在 copy pending 期间 edit 发布，随后独立 recovery capture 在途，rev2 同路径复制等待共享槽并拒绝覆盖，最终 old file 复读 540800 RGBA8 bytes 等于 rev1 CPU 独立参考。原 live 经过 resize/undo/redo 到 rev4、recoverable4、saved None、F16 2097152 raw bytes；实际观察第二请求在 recovery 占槽时延后。真实 native application 隐藏入口 `--hidden-native-psd-window-probe` 通过 WM_KEYDOWN 路径复制 rev1 56,480 B PSD、继续绘画至 rev2，saved None，GPU/SQLite/copy writer 安全结束后精确 rev2 recovery；普通 app 窗口、实际 Slint peer、旧 worker recovery 均重新通过。未启动可见窗口、未测真实笔/Present。证据 `artifacts/v2/native-slint/live-psd-copy-proof-20270101-175102`。
- 86 workspace、8 recovery+PSD / 1 ORA、strict default/GPU/recovery/gpu-psd-copy Clippy、build audit 与 2269 standard（1 skip/8 todo）通过；lock177/524 未增加包；feature graph 保持 DX12/std/WGSL, SQLite bundled/modern_sqlite，仅显式 PSD copy 加 shared Formats。累计 target 5960.6MiB 是多 profile/cache 非 release；拆分隐藏 probe/lifetime 使 native 源码长文件仅原 WinTab adapter。Hosted 已有 panel-native 成本结果归档如上，不再重复。下一步安全 PSD 单层 8bit 原件读取/完整坐标、旧文件外部变化指纹与明确文档位深，保留源文件；普通 PSD 同路径 Save 及多层/16bit/原格式仍需独立证明，禁止把 copy 回执升级为 saved。

## 第二十三轮 · 严格单层 8-bit PSD 真实打开（原件保护）

- 复用现有 Sutu PSD encoder 的已知结构 guard、PackBits codec 与 DPI 解析，新增只读 single-layer import。首先查 8BPS/8bit RGB+A、尺寸/字节预算、单层及已知资源；仅可编辑 visible/unlocked normal、100% opacity，未知 mask/额外 layer/高位深/复杂数据拒绝，严格 RLE 每行实际长度及完整压缩字节消耗，按 layer rect 放回完整画布；原始四个 composite 通道必须与 layer 逐样本相等，不能偷偷用合成图扁平化。稀疏、空图层坐标及 UTF-8 名称/DPI 保留；旧 PSD parser/Save 路径不改。native storage 只读限定路径，用 SHA256 内容指纹保留原始目标版本（同长度外部修改亦检测），未知格式/位深/多层/不一致 composite 明确失败且原件字节不改。PSD-only 加已锁定 SHA2（无 SQLite 或 GPU）。
- 8-bit source → F16 premultiplied 稀疏 root 必须精确 roundtrip 原 RGBA8；所有 256×256 颜色/alpha 组合的测试通过，alpha=0 隐藏 RGB、预算或不能精确表达拒绝。实际新的 GPU device 恢复 imported root rev0、540800 bytes 与源一致；GPU worker 启动时在同一个 surface device 上传已验证 root，恢复失败不能退到空白，owner 继续消息 pump。
- `--native-paint <new-recovery> --open-psd <absolute-psd-source> [--panel <exe>] [--export-copy <new.psd>]`（optional gpu-psd-copy feature）真实应用入口后台只读打开/转换后接新 GPU root。只对已验证打开源设置 source baseline saved=0（非新 Save 事务）；编辑后仍 saved=0 直到匹配真正保存回执。当前源路径明确保护，不覆盖。实际 hidden `--hidden-native-open-psd-probe` 多轮，生成 1024×768 单层 PSD：第一有效提交帧 rev0、3145728 RGBA8 bytes 独立 readback 精确一致、undo0；接纳两笔、双 close/Cancel/resize、最终 rev2 undo2 saved0、SQLite reopen 2 F16 tiles 1048576 raw bytes，原 PSD 文件完整字节未改变。现有新画布、异步 copy、GPU recovery 仍通过。未启动可见窗口、未测真实笔/Present。证据 `artifacts/v2/native-slint/psd-open-proof-20270101-175907`。
- 87 default workspace tests、7 recovery+2 PSD/1 ORA、2 GPU compat tests、strict Clippy 各 feature、依赖 audit 通过；lock177 与 panel524 未增长；累积 target 6066.7 MiB 是多 feature/debug cache、非安装包，不清旧缓存。接下来对**明确 8bit 且支持全部语义的源**提供真正新目标 Save As（保持 layer name/DPI、版本目标回执与原件不动，失败保留旧目标；仍不得把 compatibility copy 记为 Save）；普通同路径保护、多图层/16bit、旧 .sutu 和完整 UI 再继续。原生日常 PSD 完整工作流不是本轮已验收。

## 第二十四轮 · 真实声明 8-bit 单层 PSD Save As 新目标

- 复用现有显式冷捕获及独立 PSD file worker，增加 typed Save As intent/profile（保留 layer name 与 DPI），new target 在同目录 stage、完整重新解码校验 editable layer + composite、同步并以 no-replace hard link 发布；已有目标、源相同路径、不能保证 no-clobber 的卷均不得覆盖。写后重新读取精确 target SHA256 fingerprint，只有 worker/owner 匹配 request、document、revision、target generation、target path 的成功回执，才更新当前文档目标及 saved revision。失败/过期回执保留原目标，晚到 rev1 不覆盖已提交 rev2。共享 capture 队列拒绝不匹配的操作，正常绘画没有同步 readback。
- 原生原型入口 `--native-paint <new-recovery> --open-psd <absolute-source.psd> --save-as <absolute-new.psd>`，F9 仅是验证命令，不是正式快捷键。实际 hidden HWND 两轮成功：首帧 rev0/saved0，另存 rev1 精确 3,145,728 RGBA8 bytes，下一笔 rev2 可以继续，saved1/committed2/recoverable2、undo2；新目标重新打开 DPI180、原层名保留，源 PSD 完整字节不变。collision fixture 的已有目标与源文件均不变，目标及 saved0 保留，committed2/recoverable2。关闭期间等待已接纳的文件回执，实际应用 close/cancel/resize、恢复数据库重开及原有 PSD open、copy、Slint peer 回归均通过。
- Windows 本机 88 default workspace tests、9 PSD+recovery / 1 ORA、strict Clippy（default/GPU/recovery/gpu-psd-copy、PSD-only）、build audit、双 Save As、collision、open-only、copy-only、live panel probes、diff check 通过。证据 `artifacts/v2/native-slint/psd-save-as-proof-20270101-181734`；从睡眠恢复后 sccache socket 失效，重跑时仅当前进程清除 RUSTC_WRAPPER，未修改全局配置。此前 c4405397 的 GitHub Native Sutu verification / Native Slint panel verification 均通过。锁文件 177/524 不增长，累计 target 6083.5 MiB，为 debug 多组合缓存非发布包，不清理用户缓存；无 Tauri/Electron。
- 同路径普通 Save 尚未启用。其安全门禁包含生成 A/B PSD 的确定性竞争：分别测试外部原地修改及另一进程在最终身份/内容验证后、发布前替换路径，不能仅依据 SHA 检查后的独立 rename 或 ReplaceFileW 即宣布条件替换；不能覆盖未验证外部更新，更不能盲目恢复 backup 覆盖第三方新版。若不能证明保留外部变更和未保存状态，保持 no-clobber Save As。分层/16-bit PSD、旧 .sutu、完整 UI 和真实笔/可见 Present 仍未验收。未触及用户作品。

## 第二十五轮 · PSD 跨进程外部编辑竞争门禁

- 在独立临时目录生成三个合法的同尺寸、同层语义的 PSD A（打开原件）、B（外部版本，与 A 字节长度相同）、C（待保存）。固定同步点：最后一次 source fingerprint 验证通过，真实第二进程先完成原地修改或整体 rename 替换为 B，再让发布逻辑继续。两种情形均证明旧 A 的 SHA 验证无法使随后独立 `fs::rename` 具备目标身份条件：在专门的生成夹具中 B 会被 C 替换（这是故意证明不安全的反例，不是启用原地 Save）。改写实际作品的旧/新生产路径均未被测试触动。
- 同样的跨进程竞争对正在使用的 no-clobber 保存路径验证：尝试以同路径写入被拒绝，B 的完整字节保持；另存新目标 C 的指纹和完整字节通过，B 仍不变。原生同路径 Save 继续保持未启用；Windows 带备份的 ReplaceFileW 也需要平台层身份条件的独立证明，不以有备份即授权覆盖外部版本。产品应明确提示另存/冲突；未匹配保存回执不得标记 saved。
- Windows 本机 PSD-only 5 tests、组合 recovery/PSD 12 tests + ORA 1（包含真实子进程夹具）、组合 strict Clippy、diff check 全过，证据 `artifacts/v2/native-slint/psd-save-race-proof-20270101-181942`。无新依赖、生产代码不变；继续新建显式位深/保存和分层文档引擎，不等待此门禁阻塞其他开发。

## 第二十六轮 · 声明新建 8-bit PSD 与新目标保存

- 新的正式原型声明 `--native-paint <new-recovery> --new-psd8 --save-as <absolute-new.psd>`，现阶段固定 1024×768、72 DPI、Layer 1；与打开 PSD 明确互斥。未声明的 F16 原生新画布不能只给 Save As 路径就被当作 8bit；仅允许兼容副本，不记 saved。未指定目标/同时声明打开与新建均在窗口创建前拒绝。Save As coordinator 固定文档 profile，成功安装新来源 fingerprint（此前 untitled 无路径），失败不制造保存目标；现有打开 PSD 的 layer name/DPI 仍按原 profile 保留。命令 F9 原型并非正式 UI 或快捷键。
- 实际隐藏应用 3 轮新建成功：初始透明可编辑 root rev0、saved None / undo0；第一笔 rev1 精确 3,145,728 RGBA8 bytes 新 PSD 可重开，第二笔在保存期间成功并保持 dirty（committed2/recoverable2/saved1/undo2）。新建碰撞失败则 saved None 且 destination 字节不变、recovery 到 rev2；打开源碰撞仍 saved0/原源不变；新目标的 72 DPI/Layer 1 正确。已有 open / Save As / copy / Slint peer 回归通过，不启动可见应用。三项 CLI 无效组合明确失败，未创建文件。
- 88 workspace、default/recovery/combined strict Clippy、build audit、diff check、上述 actual hidden probes 通过，证据 `artifacts/v2/native-slint/new-psd8-proof-20270101-182109`，lock177/524 不变、累计 debug target6089.5 MiB；未改变旧宿主、未清用户缓存。同路径普通 Save 仍受第二十五轮安全门禁限制；后续需要图层文档/多层与高位深、旧 .sutu、完整可见原生应用、真实笔和 Present。保存完成回执与物理呈现不是同一个证据。

## 第二十七轮 · 唯一 Engine 整根图层身份与 CPU 两层纵向

- 将真实现有 `Snapshot<T>` 从单 TileMap 迁为 immutable `LayerRoot<T>`（ordered raster layers、stable LayerId、名称、各层 Arc sparse tile map），没有另建文档 owner。旧单层是 LayerId::BASE。Snapshot 的 tile/tiles/pixel 是明确目标层视图；layer_info/for_layer/total_tile_count 提供整根与按层访问，旧单层 rgba8 在多层根明确拒绝，不冒充合成。历史/保存 barrier pin 整根（不是选中层或两个分离历史）；画笔 Request、Ticket、PreviewKey 固定 LayerId，选择层不改变文档版本、不写历史，本轮保守地拒绝队列未完成时选层/新增层。新增层走同一 Engine 单写者；分支撤销后 ID 不复用、上限256 layers/name256 bytes、max_tiles 为整文档总量。NoChange 只比较实际目标层并共享原整根指针，避免扫描其它不可变层。
- 当前添加/选择图层 API 仅开放 CPU reference（不是新产品实际多层）。设备拥有的多层恢复仍拒绝；旧单层 ORA/PSD/reference SQLite 从多层根失败且不会产出扁平文件。CPU 两层夹具同坐标 red/blue 独立，选择不进历史，stale preview（同文档版本但不同 LayerId）被拒绝，真实 job 目标不转移，整体 undo/redo/save pinned layer order、退役 ID、总瓦片预算失败不动旧根全部通过。已有 single-layer GPU 笔触与 GPU recovery 不变；为避免增大 FrameContent transport，异步 preview completion 共享单个 Arc<PreviewFrame>，ready/last-preview/worker 复用，不重复 clone preview tile map。
- Windows 91 workspace、12 recovery+PSD tests / layer guard & ORA 各1、default/storage/GPU/recovery/combined strict Clippy、actual RTX5090 document/prefix/composite 单层 540800 bytes、GPU F16 recovery exact 2097152 bytes、隐藏 live owner/SQLite、new PSD/save-as、panel、audit/diff check 通过。证据 `artifacts/v2/native-slint/layer-root-proof-20270101-182621`；lock177/524，debug 多 feature 缓存6188MiB，非发行体积，无新依赖。
- 下一步在同一整根扩展透明 normal 合成、可见性/opacity/锁定/层序事务和实际 GPU 验证，所有 GPU 消费者必须明确区分文档合成与目标层采样；旧 source 保存 profile 的名称需归入同一文档元数据而非独立重复事实。LayerId 必须贯通实际 display/preview/恢复 capture、SQLite schema、PSD editable layers 后才对产品开放新增层；现阶段只声明 CPU 两层模型，真实 GPU 多层、真实文件多层、16bit、旧 .sutu、完整 UI/笔/物理 Present 尚未验证。

## 第二十八轮 · CPU raster 图层属性事务与 normal 合成参考

- 在同一 immutable LayerRoot 增加 LayerInfo opacity（0–255）、visible、locked；CPU reference 的 `edit_layer(expected_doc_rev, LayerId, LayerEdit)` 支持 Rename/Opacity/Visible/Locked/MoveTo/Delete，拒绝过期版本、pending 编辑、非法名称/层序及删除最后一层；no-op 不推进版本/历史。图层修改和新增共用唯一文档发布边界与整根 undo/redo；选择仅会话。隐藏/锁定目标在提交及活动 preview 前明确 LayerNotEditable；锁定不影响合成。层透明度不修改本身像素。
- 有界 CPU normal composite（由底至顶、straight RGBA8 integer reference、逐层按 opacity 调 alpha、单独 byte/work budget 预检），与明确的 layer_rgba8/legacy 单层保存分离。验证同点 opaque red + blue 128 opacity=127,0,128,255，隐藏与反向层序恢复 red，锁定仍显示但不可落笔，重命名/删除/整根 undo/redo 恢复原 name/opacity/visibility/lock/tiles；之前的 immutable save snapshot 不变，旧 revision/无操作以及 work/byte 预算拒绝。旧单层 codec guard 加强：哪怕一层，只要不是默认 BASE/Layer 1/visible/opaque/unlocked，也拒绝不保全元数据的 ORA/PSD/recovery 旧参考路径。GPU 现仍 single-layer 开放，此 CPU oracle 未冒充 GPU 精度。
- Windows 93 workspace、12 recovery+PSD / layer guard2 + ORA1，全部 strict Clippy、实际 RTX5090 单层文档/preview/error≤原基线、GPU F16 exact recovery、hidden live owner/recovery/new/open/save-as/panel、build audit 与 diff check 通过。证据 `artifacts/v2/native-slint/layer-meta-proof-20270101-182857`；lock177/524、累计 debug cache6196.5 MiB，无新增包或宿主。下一步真实 GPU normal 合成与目标层 preview 局部替换，同一 LayerId/全根/层属性及 GPU recovery/PSD 保护，真实多层产品仍未开放。

## 第二十九轮 · RTX5090 实际 raster normal 多层显示与下层实时预览

- 将已验证的同一 Engine 图层事务泛化到设备拥有 tile root（实际应用未接图层 operator，不提前放开多层）。正常 GPU display 逐 visible ordered layer 的 sparse tiles 绘制，shader premultiplied RGBA 同时乘 opacity；preview 替换**目标 LayerId 自己的瓦片并处在原图层顺序内**，不是把下层临时笔迹追加到最顶层；expected key 包含 target LayerId，与 root version/geometry 继续共同门禁。无实时 CPU readback。现阶段是 normal 层直接对显示目标的有界参考合成，多个透明层叠加的高精度 F16 合成缓存及性能仍需专测，不能把 8bit 显示目标当作保存权威像素或全混合模式验收。
- RTX5090 真离屏多层 fixture：画布 520×260，两层跨瓦片同轨迹，red bottom + blue top opacity128 overlap=[127,0,128,255]；对完整帧 CPU oracle 每通道误差≤1。下层 green held prefix、上层 blue 仍盖在正确层序，overlap=[0,127,128,255]，旧 authority 保持，Up 提交后 540800 byte full frame 与 held prefix 完全一致，迟到旧 preview 拒绝。两个 layer 的独立 cold pixels 各 540800 bytes 对 CPU 完全一致；隐藏上层、move top→bottom 和整根 undo 恢复预期帧。旧 single-layer cold_rgba8、同步及异步 SQLite capture 在多层/非默认 metadata 明确拒绝，不能悄悄只恢复选中层。
- Windows 本机 93 workspace、12 PSD+recovery/2 layer guard/1 ORA、default/storage/GPU/recovery/combined strict Clippy、上述 actual multi-layer GPU probe、既有 single-layer display/preview/recovery/live owner/new PSD+Save As/panel，audit/diff check 均通过。证据 `artifacts/v2/native-slint/layer-gpu-proof-20270101-183139`；lock177/524 不增长、累计 debug cache6199.8MiB，不清用户缓存。实际产品仍未开放多层，待 LayerId+manifest 精确 GPURgba16F 恢复及分层日常 PSD/真实文件语义；无可见应用、真笔或 physical Present 证据。

## 第三十轮 · SUTR SQLite v2 分层整根精确恢复（真实 GPU）

- 现有唯一 Snapshot/Engine 整根增加有界 LayerManifest（底→顶 id、UTF-8 name、opacity/visible/locked、active layer、next-layer watermark）及 LayerTileKey=(LayerId,TileCoord)。水位存于 snapshot，undo/redo 不回退、恢复复用水位而非从可见最大 ID 重新分配；完整验证非空/唯一 ID、选择属于根、名称与层数、全局 tile/byte budget，fresh session 不伪造历史。现有 SUTR 数据库 version 2 明确回收层 metadata/tiles；原 v1 及非本格式直接拒绝、字节不改、不自动迁移。
- SUTR v2 在同一 SQLite 单 writer/WAL FULL/CAS 事务持久化 head、ordered manifest 与 (layer,x,y) tile；SHA256 覆盖 manifest 及 tile 地址+原始 payload，LZ4 exact bits 保持。连续 delta 即使 metadata-only（层序/名称/透明度/可见性等）也推进一致 head；删层必须删除该层全部 tile，孤儿/越界/预算/水位倒退拒绝，故障回滚保持旧根。后台 writer digest index 以 LayerTileKey 取差，整个 manifest 作为本次回执内容。CPU 两层同坐标独立，完整 checkpoint、属性/层序/删除与只 metadata delta、旧 v1 原件保护、manifest corruption、真实子进程在 manifest/tile 更新后 head commit 前 exit73，重开旧 head+metadata+完整 tiles、重试成功；恢复新 doc 后 ID 不复用。旧 ORA/PSD 单层不保真仍拒绝多层，不把内部恢复算日常 Save。
- 实际 RTX5090 两层 520×260、半透明同坐标共8块4,194,304 raw F16 bytes，逐层共享冷路径同步/每次一块非阻塞 staging 逐字节一致，独立 SQLite checkpoint/delta/metadata-only revision、全 manifest 对照；另建 GPU device 重开 exact bits，新文档 identity/fresh history，继续笔触和原 GPU 对照一致，已撤销临时层 ID 不被重新分配。旧单层 Save As/copy 仍明确拒绝 layered capture，不出现扁平化/误标 saved；实际产品的多层 operator 尚未开放。独立 worker 以 same-coordinate LayerTileKey digest index 接收 metadata-only revision，GPU capture worker 真实单层续画/冷 staging/late ack 保持验证。
- Windows 本机93 workspace、15 recovery+PSD / 2 layer guard / 1 ORA、各 strict Clippy、两轮 actual RTX5090 层级精确恢复、GPU document/preview、asynchronous GPU worker、hidden live owner/recovery、新建/打开/Save As/碰撞/panel、build audit与diff check 全通过，证据 `artifacts/v2/native-slint/layer-recovery-proof-20270101-184812`。lock177/524、debug 多组合 cache6235.6MiB（非发行体积），无新依赖。下一步是已声明 8bit 的分层 PSD 真实可编辑各层读写（记录真实 top/bottom order；保全 name/opacity/visible/合成、未知/锁定不能安全表达时拒绝），文件保存回执继续独立于 recovery；后续整合 document DPI/format/source metadata、旧 .sutu、产品 UI、实际笔/Present。未宣称支持任意 PSD/16bit 或物理设备验收。

## 第三十一轮 · 严格分层 8-bit PSD codec 与实际逐层 F16 互转

- 复用原严格 PSD 结构/DPI/PackBits reader，统一 normal raster 多层解析（总层数≤256、所有层 full-canvas + 独立合成预算先验证）：保留层名 UTF8、可见性、0–255 opacity、稀疏裁切坐标、透明空层、各 editable RGBA8；逐行 RLE 完整消费、全部 composite 四通道与有序 normal layers 的确定性合成一致。非 normal、mask、clipping、protected/未知标志、额外 metadata/资源、高位深/未知格式、错误 composite 或预算不足均拒绝，不套旧通用 parser 解码未知内容。单层 wrapper 保留旧 8bit/visible/opaque 限制及旧预算。
- **层序以实际 fixture 而非猜测为准**：本机已安装 psd 0.3.5 的 Photoshop-recognized fixture `two-layers-red-green-1x1.psd` README 验证 bottom green/top red，原始记录为 Green→Red；`rle-3-layer-8x8.psd` 和 `transparent-top-layer-2x1.psd` 原始记录 Red→Green→Blue。因而保留原 shared writer supplied order（底至顶），现有 generic parser 对 psd crate 的反序再 reverse 恢复正确顺序，无需改旧宿主。新 native writer 用明确的正常合成而非 writer 旧 fallback（白底），复用现 same-dir staged sync + atomic no-clobber hard link；写前严格重开校验所有 editable pixels/metadata/DPI，成功才生成 target fingerprint。未知外部来源不覆盖。
- 生成四层真实 PSD：Bottom 红/Upper 蓝 opacity128/隐藏绿/透明空层，DPI180，独立 generic reader 层序与 strict reader 一致；整 canvas 每层字节、opacity/visible/UTF8 name/空层保持，中心 exact 127,0,128,255；预算提前拒绝、已有 target 原字节保留，刻意错误层序+原 composite、保护标志/非 normal 拒绝。新 source reader 整份文件 SHA 校验独立于内容验证。真实 RTX5090 17×9 两层不同 RGBA8/opacity/visible/name 转 exact F16 root→设备恢复→独立逐层 capture/转换，每层612 bytes完全一致，aggregate layer/byte budget、隐藏 RGB（即使隐藏层）、现有 writer 无法表达的 full lock 明确拒绝；内部 exact F16 recovery 不受影响。不引新 feature/依赖，不把兼容副本当日常 Save。
- Windows 93 workspace、16 PSD+recovery / 2 layer guards / 1 ORA、strict all、RTX5090 layered document/preview/F16 recovery/PSD8 conversion、真实 worker 与隐藏 new/open/save-as/collision/panel、audit/diff check 全过；证据 `artifacts/v2/native-slint/layer-psd8-codec-proof-20270101-185400`，lock177/524不增，累计 debug cache6251.4MiB，非发行包。下一轮接 actual application import + pinned save worker，使用同一 manifest layer info 保留 name/opacity/visibility，另存新目标回执只确认固定 revision，DPI与声明位深/源目标需要完整文档 metadata，正式多层 UI 尚未开放；不启用不安全同路径覆盖，不称任意 PSD/16-bit 或真笔/Present 已完成。

## 第三十二轮 · 实际原生三层 PSD 打开、编辑、后台另存与可恢复整根

- 原生 `--native-paint <new-recovery> --open-psd <source.psd> --save-as <new.psd>` 接实际 strict raster loader，后台读取与逐层 F16 staging。每层名称/可见性/opacity 成为唯一 Engine 的真实 LayerInfo（不再额外用单层 profile 名称替代 engine），确定性选择顶层可见层，隐藏层保持原像素不参与合成；打开初始 rev0/saved0，未支持语义拒绝而不 flatten。临时内部 SUTR v2 recovery 保留所有层身份和原始 F16。Save As 在原有 worker 收到 pinned document/revision 的整根 capture 后逐层显式8bit转换→ordered PSD byte writer→严格重读→no-clobber publish→匹配 target fingerprint/token 才改变 saved/当前目标。copy/F8 独立不推进 saved，旧单层兼容路径明确拒绝不能完整表达的层数据。新建 PSD8 及旧打开单层按同一 writer 验证。声明 8bit 与 DPI 此轮仍由 app owner 显式管理；后续并入 immutable document profile/恢复 metadata，外部目标关联依验证后的回执独立管理。
- 两轮实际 hidden native application 三层 1024×768 生成 PSD 源：初始真实 GPU 各层 9,437,184 RGBA8 bytes exact、rev0/saved0；中间可见层笔触 rev1，F9 异步 Save As 全部三层 pinned rev1 与独立 GPU 每层诊断读取完全一致，下一笔在保存期间推进 rev2（committed2/recoverable2/saved1/undo2）。下层与隐藏层原字节未改、中间层真实修改、三层名/透明度/可见性/DPI180 新 PSD 重开正确，源 PSD 字节完全不变。真实三层 collision 拒绝，existing destination/source 不改、仍 saved0，committed/recoverable2，SQLite 重开 4×512KiB F16 tiles，3 layer manifest。也复测原单层 open/Save As/collision、新建/碰撞、compatibility copy、Slint panel、关闭/取消/resize；未开可见应用，真实 Wacom 和物理 Present 未测。
- 93 workspace、16 PSD+recovery/2 layer guard/1 ORA、strict all、GPU/恢复/worker/hidden owner 和上述实测、build audit/diff check 全通过，证据 `artifacts/v2/native-slint/layer-psd8-app-proof-20270101-185641`；lock177/524、累计 debug cache6255MiB，无新依赖。下一步真实文档 DPI/declared bit-depth profile 贯通 immutable root + recovery，产品 UI 的图层 operator 走 owner 版本/active input fence 接线、再真实产品使用和人工验收；不把此次三层限定 8-bit PSD 当任意 PSD/16bit 或安全同路径覆盖。

## 第三十三轮 · 唯一文档声明 profile 与 SUTR v3

- 真实 immutable Snapshot/Engine 持有 DocumentProfile（NativeWorking / Declared PSD8，DPI 1–65535）；GPU 工作储存 F16 不等于用户声明8bit。新建 `--new-psd8` 构造声明 DPI72，打开 PSD 从严格文件 DPI180 等带入整个 GPU restore root；source path 与 SHA 仍是独立目标回执，而非重复内容元数据。旧 OpenedMeta/SaveAs 重复 DPI 移除，显示与 writer 取同一 pinned root profile。Save As request 在队列前明确拒绝 undeclared F16；后台匹配 captured DocumentProfile 和 request identity 后才允许 declared layered RGBA8 文件转换，输出目标文件 profile 与 pinned revision 一致。F8 compatibility copy 保持显式“不标 saved”；不能把 recovery 当 File Save。
- SUTR schema v3 head 增格式声明与 DPI，head+manifest+tile address/bits 各自完整性 SHA256，same-document CAS 不允许在 delta 中偷换 profile；旧 SUTR v1/v2 及其他原件显式拒绝且不改字节。实际生成夹具 PSD8 DPI180→SQLite→fresh CPU document profile 一致，错误 redeclare/有效值 DPI 篡改/hash不匹配拒绝，前一 revision 保留。GPU 实际 8 层瓦片（两层共4,194,304 raw bytes）F16 v3 exact capture/新设备恢复，分层 declared PSD8 DPI180、每层 bytes 独立精确，伪 undeclared F16、locked/hidden RGB/aggregate budget 拒绝。重开 recovery 目前只保留内容+profile，不凭旧 path 伪造 saved 或擅自覆写文件。
- Windows 93 workspace、18 PSD+recovery / 2 layer guard / 1 ORA、实际 host declared SaveAs queue guard1、strict all、RTX5090 GPU/F16 v3 恢复、异步 worker、两轮实际三层 PSD Open/SaveAs/collision/new/open-only/copy/panel、隐藏恢复的 DPI/format 声明对照、audit/diff check 均通过。证据 `artifacts/v2/native-slint/document-profile-proof-20270101-190014`（gpu-recovery-v3.log 为修正 schema 标签后的真实重跑）；lock177/524，无新依赖，累计 debug 多 feature cache6348.5 MiB（非发布包）。下一步原生产品型 Layer operator/Slint panel（有界分页、selection不入历史、held pointer/pending期间拒绝改变目标、隐藏/锁定不接纳新笔且不让 held tail穿透、协议重连版本/lease/旧回执门禁），保持绘画 owner 与 UI 独立。真正可见笔感/物理 Present、未知 PSD/16bit/旧 .sutu、同路径 Save 安全门禁仍待。

## 第三十四轮 · 可复用 Slint LayerPanel 与版本化图层 owner

- 新的实际 Slint LayerPanel 复用 SutuButton/SliderField，接同一个 document owner 的新增、选择、可见、锁定、透明度、上下移动、删除和有界分页。图层命令携带 document revision + layer view revision；选择不写历史，编辑走唯一事务和整根 undo/redo，held pointer/pending 期间拒绝改变目标。隐藏/锁定图层吞掉完整 down/move/up，不能在笔按下过程中穿透到其他层。最多8项的 Arc 缓存分页，显示名称限制64 UTF8字节，4KiB frame 上界用长名称实际验证；不为每个采样重建图层列表。UI 旧回执/lease 守卫与同版本 view 检查，按钮 Down 冻结身份、SliderField 切换身份取消拖拽/数值稿，避免旧交互改错层。协议支持 rename；真实 UI rename、缩略图、范围/多选和 dock 布局尚待。Ctrl/Cmd/Shift 修饰点击暂明确拒绝普通选择，原有缩略图 alpha selection 与范围锚点约定记录于 UI 元素库设计，不冒充已实现。
- 实际 offscreen Slint 控件 7 个命令，rev6/undo6，剩余 LayerId2 opacity128、hidden/locked；身份切换时旧按键/滑条动作被取消。两次真实 hidden Win32 owner + 独立 Slint 进程，新增图层/透明度后同一 live owner 收两笔 GPU 输入，仅目标层改变，base 不动，rev4/recoverable4/undo4/saved None；关闭 SQLite worker 后重开 1×524288 F16 bytes 与 layer manifest，panel 最终版本相符。已有实际三层 PSD/open/save/collision、单层、GPU/F16 recovery v3、独立 panel process replacement 均复测。未启动可见应用，真实 Wacom/物理 Present 未测。
- 95 workspace、18 PSD+recovery / 2 layer guard / 1 ORA、default/storage/GPU/recovery/copy strict Clippy、原生窗口 Slint build/test（1 streaming test）及 native-window strict Clippy、UI library 与 layer panel probes、build audit/diff check 均通过。证据 artifacts/v2/native-slint/layer-ui-proof-20270101-191023；lock177/524不变，无新增依赖。Slint 仍无 engine 依赖，复用 shared target。误从根目录执行 panel manifest 的本次独立临时 target 已核对路径/时间并清理，未清用户旧缓存。下一步让选中层与分页同步并接真实输入/笔刷，本阶段不是完整可交付绘画应用。

### 图层分页补充

- 初次打开显示 active layer 所在页；主动选层、跨页移动、删除导致 active 改变、undo/redo 改变 target 所在页时跟随，不打断用户单独翻页浏览。保持版本门禁及 selection 不写 history，普通笔触不重建缓存。
- 21层长名称分页 frame/旧版本/lease guard 与 9层跨页移动、undo/redo、同目标重新定位测试通过；96 workspace、default/combined strict Clippy、实际 hidden Slint+GPU layer panel recovery rev4 重测通过。证据 artifacts/v2/native-slint/layer-page-proof-20270101-1916。无新依赖，真笔与 Present 未测。

## 第三十五轮 · Windows 独占 WinTab 捕获与真实 HWND 合成流

- 实际 native-paint 入口增加 --input-backend pointer|wintab，默认保留 Pointer（支持鼠标）；WinTab 原型明确 pen only、窗口标题标注，未知/重复参数在 HWND、设备或恢复文件创建前拒绝。WinTab 使用旧共享 DLL/系统 context 和 packet adapter，不搬旧宿主。此模式新 context 以 disabled 打开，只在本机所属 canvas HWND 前台且 document owner 已允许 input 时 enable/overlap，离开或关闭禁用，不在后台周期抢占；旧 WinTab CSS 路径原行为保留。真实驱动的 pressure axis 必须声明有效零起点/正最大值，不猜测；native packet 直接走 physical desktop pixels，不经过 CSS/DPI 二次变换，使用单调 QPC arrival 及独立 raw driver clock，保留压力、倾斜、旋转字段。不宣称实际 Wacom 端到端时间。
- Native PacketStream 严格512点有界、32点批处理，溢出 abort 不 coalesce；generation 变更清掉旧包。WinTab serial 缺口/回绕/queue-error、切换 cursor、unsupported eraser、丢失 context 均测试，取消整段待提交 contact，焦点/geometry/close fence 后要求同 cursor release 再允许新 Down。唯一现有 HostSession/PointerOwner 负责 V3 admission，WinTab 模式不读取 WM_POINTER history 或兼容鼠标，不建立第二笔刷或文档 owner。HWND move/resize/focus fence 与 stream retire 联动；窗口外 Down 吞整个 contact，不在进入画布时补画；CPU fixture 负屏幕坐标+150% DPI+panned geometry 验证同一物理映射、旧 epoch/混源不发布。输入错误、driver failure 即使在 recovery 启动或 Close/Cancel 时也显式报告，不 silently fallback。笔感生产实现仍待（目前 GPU 圆点参考笔，未用 tilt 变化；画布外边缘 clipping、橡皮反转及初次焦点笔下的处理需要后续真实交互验收）。
- 使用同一 actual native application 的 hidden WinTab 模式，绝不打开 WinTab DLL 或实体 context，只经真实 WM_APP→PacketStream→owner→RTX5090 GPU→SQLite；两轮先接纳 held prefix 再故意取消，旧尾包和窗口外接触不产生 history；之后两笔 rev2/undo2/recoverable2/saved None，resize/close/Cancel 正常，关闭后 reopen exact recovery rev2/524288 F16 bytes。真实 Pointer hidden窗口、Slint 多层面板 rev4（仅活动图层被修改）与三层PSD open→SaveAs 9437184 bytes/rev1、新笔 rev2/source保护均复测。没有注入真实系统 pen 或启动可见程序，也未争抢 Wacom；无物理 Present/手感/真实压感结果。
- Windows workspace 102（共享 input 40 + host panel/input 21 含新增门禁）、default/GPU/recovery/copy strict Clippy、两轮实际 hidden WinTab/Pointer/panel/layered PSD、非法 CLI 参数与 build audit/diff check 全过。证据 artifacts/v2/native-slint/wintab-proof-20270101-1920；lock177/524不变，target6855.9MiB累计 debug缓存，非发布包；未清用户缓存。源码审计旧 wintab_backend 818 lines（原例外上限854），拆出 driver/coordinates/native_gate，不提高预算。下一个关键阶段：实际笔刷 recipe、压力映射、间距/透明度/flow/hardness/笔尖纹理与 Class A GPU executor，保持旧 Sutu 行为并与独立参考验证；RGB 默认/未来 pigment 接口按单独计划，不添加未选定算法。

## 第三十六轮 · Class A 圆笔版本化 recipe 与旧 Sutu 独立采样 oracle

- 原生 engine 新 brush 模块持有 immutable Round V1 recipe：旧默认20px/spacing=.25/flow1/opacity1/hardness1/size-pressure off/flow-pressure off/opacity-pressure on，RGB V1 仅作为颜料接口预留；冻结实际 Float32 LUT（不重拟合用户曲线），保留分离的每 dab flow、pressure alpha ceiling、最终 stroke opacity。复用旧 computeControlledSize、圆 tip spacing、subpixel 1px/squared coverage 语义，原 reference GPU stamp 不变；尚未接实际 host/GPU 圆笔，不宣称完整笔感。
- Port 原 Sutu KritaSegmentSampler 与 direct pressure pipeline （无 smoothing，明确不包含低压 fallback/continuation、texture、jitter、反馈/完整工具配置）；保留亚像素 doc 坐标、归一压感、倾角、旋转与单调输入时间，按 Down/Move/Up state 固定 recipe，短 tap、低压起笔、Up tail 去重、held preview 不 finalize。超密/预算不静默调整 spacing、不推进 carry；调用者可继续明确取消或重试。旧源码实际生成 TSV fixture，Vitest 读取检查与旧行为一致；native Rust tests 对照 7 条实际 direct pipeline（36 dabs；跨tile、tap、动态间距/nonlinear LUT、buildup 时间/距离去重、zero pressure）+8 segment cases，1e-9 坐标/压力及精确时间，全部通过。
- Windows 108 workspace、default strict Clippy、pnpm verify:standard 2270 passed/1 skipped/8 todo、oracle 通过，证据 artifacts/v2/native-slint/round-planner-proof-20270101-1930。无新依赖或旧生产源码改变。后续保持同 recipe/plan，旧 computeBrush.wgsl 的 hard AA/soft mask/alpha darken ceiling 与最终 stroke opacity 实现到实际分块 GPU executor（不是重复 source-over 每 dab）；以旧 shader 数学、CPU oracle 与 GPU 实际跨tile/分段证明为准，再接产品入口和真实笔；真实 Wacom/Present 未测。

## 第三十七轮 · 实际 Class A 圆笔 GPU 分桶与长笔硬件证据

- 以旧 computeBrush.wgsl 圆 tip 公式实现原生独立 round shader/CPU reference：hard AA、soft Gaussian 外延、alpha-darken per-dab ceiling/flow，以及整个笔划只施加一次 stroke opacity 到原 premul RGBA16F；新 tile immutable，常量RGB class A，不实现未选定颜料模型。8×8 ordered bin 按实际 footprint 分配索引，预算按相交 workgroup、计入 dab count；完整 CPU unbinned vs binned 跨四tile像素逐点完全一致，索引顺序、预算拒绝。GPU pipeline只在显式使用时创建，整个笔划 dab buffer 上传一次，tile仅带本地ranges/indices；old reference stamp、默认核心依赖和现有 owner不变。
- RTX5090 两轮实际离屏新 GPU shader 4 tile、两层次连续笔划，2,097,152 channels 对 CPU reference 最大误差0.00048792（F16），5099 painted pixels，immutable base保持。实际7K行程从RoundStrokePlanner输入281点产生1167 dabs/28 tiles，binned work2,426,383 vs old per-dab至少一整tile work76,480,512（这是执行预算计量，不是速度比），560 sampled channels准确。28tile GPU提交+等待实测18.20/23.21ms（另一次15.80ms），不含cold readback，不等于实体笔延迟、物理Present或产品帧率。
- 111 workspace、default/GPU/combined strict Clippy、两次真实 round硬件 probe、旧GPU document/preview/layer and reference tile、隐藏Slint layer rev4、audit/diff check均过。证据 artifacts/v2/native-slint/round-gpu-proof-20270101-1942，lock177/524不变、target6928.5MiB累计debug cache，未清用户缓存。下一步把 RoundBrushStroke 的 immutable recipe/sample/plan接到现有 Engine Job/PreviewWork/HostSession→GpuWorker（同一个写owner、固定 prefix 与 final、active/history、failure/oversized/pending fences），真实产品入口不得用未接线的probe冒充。补真实 partial tile/分批验证和实际旧刷 smoothing/fallback/texture，实体板与Present仍未测。

## 第三十八轮 · Round V1 接实际唯一笔触事务/可选应用入口

- Engine 新 PaintStroke（Reference / Round）保存 frozen RoundRecipe 与 document subpixel 样本，原 reference 通过同一 submit/Job/PreviewWork 兼容，重复请求核对所有冻结值；Round完整提交必须 Down…Up，active preview不得提前Up，旧/异源/held、layer和版本门禁不变。HostSession真实 Down冻结recipe，物理桌面几何换算保留 fractional x/y、normalized pressure、tilt/rotation、host time；滑条改变size只影响下一笔。CPU round用同一plan与pixel oracle（CPU RGBA8量化与GPU F16区分），实际GPU worker and preview用同一 lazy RoundPipeline、immutabletile allocation，global whole-document tile budget、pending A→held B有序，未新增 owner。
- 实际 --native-paint ... --brush round|reference 可显式选择，仍默认 reference 保留原型回归；Round V1 默认旧圆形20px、black、spacing .25 / opacity-pressure on，不宣称已覆盖全部老笔刷。真实硬件 Round Engine probe：临近 partial right/bottom边界，pending A+held B在A发布前后与B最终 540800 display bytes完全一致，旧preview拒绝，base图层不动、pinned Save A不变、undo/redo精确、零coverage保持redo，边界外 F16全透明；新先前4tile与7K长笔硬件数值复测。
- 实际 hidden native application Round输入→GPU→SQLite三种：Pointer、WinTab-mode V3 stream（绝不打开实体context，held取消/旧尾/窗口外无写）、独立Slint图层/brush size操作，rev2/2/4、undo一致、reopen raw524288 bytes且实际黑色premul F16有ink；被选中层修改、base不动。新声明PSD8 Round真实SaveAs pinned rev1 3145728 bytes，第二笔committed/recoverable2 saved1；三层实际PSD8 Round open/另存 pinned rev1 9437184 bytes、source不动、未改层不丢，DPI180、recoverable2 raw2097152。真笔/物理Present未测；原reference GPU/PSD/WinTab/Slint回归全通过。
- Windows 113 workspace、default/GPU/recovery/copy strict Clippy、上述actual probes、audit/diff check通过。证据 artifacts/v2/native-slint/round-owner-proof-20270101-1953，lock177/524、累计debug6991.4MiB，无新依赖不清用户缓存。后续将版本化 RoundBrushConfig 真正接入 Slint 流量/整笔不透明度/硬度/间距/压感toggle与颜色（冻结LUT、默认RGB不提前颜料），延续原UI控件；再真实旧平滑/低压fallback/纹理、Open恢复/legacy格式与可见应用。暂不邀人测试。


## 第三十九轮 · 实际 Round V1 原生参数面板与冻结配置版本

- Panel 协议新增可选 RoundBrushState 和 EditRoundBrush（spacing 1–1000%、flow/opacity/hardness 0–100%、RGB8、三个压感开关与 buildup）；Reference 不暴露或接受 Round 参数，尺寸继续沿用单一 size 命令 1–512。HostState 由唯一 immutable recipe 导出，不另存业务副本。每次有效修改用原 LUT 重建下一笔 recipe、配置版本只推进一次，不写文档/undo。过期 config、请求重放、panel lease、无效范围均有门禁；held Down 冻结的整组参数在 Move/Up 不变，新 Down 才收新配置，原 Float32 自定义 LUT 不重拟合。
- 独立 Slint 原型新增 RoundBrushControls，用同一 SliderField、SutuButton 与右对齐属性标签；数值可以直接编辑，drag release 提交。流量与整笔 opacity 分离；属性和 RGB swatch 仅显示版本化 host state，按钮/滑条 identity 变化取消旧稿；不链接 engine，不实现未选定颜料混色。当前面板在旧 LayerPanel 后附参数区，不是最终 DockLayout、色盘或旧全部笔刷。
- 真实隐藏同一原生应用和 Slint peer：新增图层+透明度、size 20→28→100、Flow80/Opacity60/Hardness70/Spacing40、三个压感开关及 buildup、RGB 180/60/30 共11个真实 UI 修改被 owner 确认，config revision13 后两笔实际 GPU 仅改选中层，rev4/undo4/recoverable4/saved None。关闭恢复 3 tiles、1,572,864 raw F16 bytes，独立解 half 对非平凡 coverage 核对 RGB×alpha 最大允许误差0.0015，base 未变；旧 Reference、默认黑 Round、WinTab-mode（不接真实 DLL）、三层 PSD8 SaveAs 9,437,184 bytes、GPU Round 长笔/preview/undo、F16 SQLite v3 逐块恢复均重跑通过。CPU owner 测试验证 held 修改、重放/invalid/stale/lease、旧 LUT exact、新 stroke RGBA8 颜色、历史不被配置污染。
- Windows 114 workspace、native-window Slint build/test 与 gallery、default/GPU/recovery/copy/Slint strict Clippy、actual hidden probes、依赖/源码 audit 与 diff check 通过。证据 artifacts/v2/native-slint/round-config-proof-20270101-2018；root/panel lock177/524，无新增依赖，累计 debug cache6967.5MiB（非发行体积）。实体 Wacom/物理 Present 未测；下一步实际可恢复文档打开入口和/或旧刷完整低压平滑/纹理行为，不能把产品兼容与画笔手感提前标完成。

## 第四十轮 · 实际原生 SUTR 恢复打开入口（不等同普通保存）

- 新的明确原型调用 `--native-paint <absolute-new-recovery.sqlite> --recover <absolute-existing-SUTR.sqlite> [--brush round] [--panel <exe>]`。独立新目标不得与来源相同、已存在、或撞 SQLite -wal/-shm/-journal。目标 preflight 与 writer create_new 重检；不覆盖、不清理任何来源和碰撞文件。SUTR v3 原 SQLite 只读校验与有界冷解码，GPU F16 exact 才可进入，外部/空/CPU reference/已耗尽版本明确拒绝；源读和已有 PSD 启动共用异步有界 startup reader + Win32 pump，而非阻塞绘画 owner。恢复模式暂与其他 Open/new PSD/SaveAs/export 声明互斥。
- 复用唯一 GPU worker surface restore，fresh document ID 不复用来源，保留来源 revision、size、profile/DPI、ordered LayerManifest（active、锁定/可见/opacity/name、next-layer watermark）、exact F16；启动身份/元数据校验后使用同一 Engine::from_recovered_root，history fresh、saved=None，独立新 SQLite 成立且初次完整恢复回执才接纳真实输入。若初始 checkpoint 失败，明确冻结，不把源或旧路径伪装成文件 Save；关闭原件始终保留。CloseGuard 用实际 document/revision，后续同一 owner 继续编辑/恢复。拆分 application entrypoints 防源码膨胀，probe 文件 798行仍在原800上限内。
- 实际 RTX5090 两轮独立 build（gpu-recovery 与 gpu-psd-copy）隐藏原生窗口：源 doc41 rev11、三层（锁定底层/活动层/隐藏层）180dpi、watermark10 和 source 人工非8bit exact F16 pattern；fresh doc id rev11、新目标 exact baseline 后绘两笔 Round，rev13/undo2/recoverable13/saved None。新恢复重开3个 source tiles 原始 bytes 精确（包括非8bit pattern），只新增1块 active 层 tile，来源数据库 main 文件逐字节及完整解码图像不变。已占用目标/sidecar拒绝、错误CLI组合不创建目标；同一新版 PSD open/new/三层 SaveAs/碰撞、Round实际Slint参数、WinTab synthetic、异步 GPU recovery 回归通过。
- 本机114 workspace、19 storage PSD/recovery +2 layer guard+1 ORA、41 feature host（含新来源门禁）、default/GPU/recovery/copy/storage strict Clippy、audit/diff 全过；证据 artifacts/v2/native-slint/recovery-open-proof-20270101-2026，锁177/524 无新增依赖，累计debug cache7154.8MiB（非发行体积，不清用户缓存）。这还不是旧 .sutu 或完整 native 文件 UI；后续补旧 brush smoothing/低压fallback/纹理、legacy 格式与完整工具/产品界面，真实 Wacom/Present 未测。

## 第四十一轮 · 现版低压补点及可见性规则迁移到真实 Round

- 对齐旧 processBrushPoint / renderPrimaryDabs / helpers：direct pipeline 独立计数和 renderer emitted count 分离，旧 direct oracle 不变；无 pipeline dab 且原始压力正值时，普通 Pointer lane 仅 <=.08、WinTab 无 DOM seed native fallback lane <=.2 的 Down/Move 补点；可选 Guarantee lane 任意正压补点、不强行抬高可见度（暂未接用户设置，旧默认关闭）。真实 V3 owner sequence 去重，Up/零压力不新增补点；保留原 pipeline terminal tap recovery、spacing/time carry。低压补点或第一映射低压 dab 在 subpixel/transfer 后将 scratch ceiling 下限抬到 .03，不修改 flow，不重复乘整笔 opacity；旧 shader 的 .001 headroom 无效阈值仍保留，Guarantee 出 dab 不保证实际可见。
- BrushRecipe 新增 immutable DabRecoveryMode；配置修改保留 mode/原 LUT，真实 Native Pointer 使用 Standard、WinTab 使用 NativeFallback，旧 direct reference 仍独立可核对；RoundStroke 按同一配方复算 held/published prefix。真实旧 TS useBrushRenderer hook 捕获实际 StrokeAccumulator.stampDab 参数，7 case/28 dabs（raw vs mapped threshold、自定义 LUT、subpixel starter、native continuation、tiny gap、short tap、zero、guarantee 无 floor）与 Rust 各坐标/尺寸/flow/ceiling 在 Float32 rounding 2e-6 内一致；原 direct 7 case/36 dabs 和 8 segment case 保持未变。
- RTX5090 实际低压 RoundPipeline held prefix/terminal，三模式（Guarantee 包含 sub-threshold no-op 和可见两例），1,572,864 channels 对 CPU oracle 最大误差0.00000180；immutable base unchanged，legacy .03 scratch floor × .5 stroke opacity，保证出 dab 不强抬 opacity。真实 hidden WinTab-mode 更新首点154/1024、低压41/1024合成输入，原取消/退役尾包/两笔久化 rev2；Pointer、独立 Slint Round config、SUTR复开、三层 PSD8 SaveAs、Reference WinTab 全部重跑通过。分离 probe_input.rs 保持原800源文件审计不放宽。
- Windows 115 workspace、pnpm verify:standard 2271 passed/1 skipped/8 todo、strict default/GPU/recovery/copy、构建审计无新增依赖（锁177/524、累计 debug 7167.2MiB 非发行体积），证据 artifacts/v2/native-slint/round-low-pressure-proof-20270101-2030。真实实体 Wacom 与物理 Present 仍未测。下一步参考原 ToolSmoothingSession 仅 PointerEvent basic 可选、WinTab/MacNative 直通，默认桌面 none；按实际 TS committed 样本及 Up terminal oracle 移植，不引入未选定平滑算法或把 tail 当已提交，明确冻结 canvasUnitsPerScreenPx/recipe，随后旧 brush texture 和 legacy 文件/工具。

## 第四十二轮 · 旧 Pointer Basic LeashSpline 可选平滑接入原生真实笔画

- 移植现版 ToolSmoothingSession 真实使用的 committed branch：OneEuro 可选位置/压感滤波、speed-adaptive leash、dwell pin/catch-up、expression offset、16-step Catmull-Rom 弧长采样与携带 residual、Up flush/dedupe/terminal snap。旧 session 明确丢弃 buildTail；未另造尾部算法或把预测 tail 当提交笔迹。控制列表仅保留上一段与待提交 anchors，一次 raw 更新压缩一次；控制/输出65536有界，超预算拒绝且不消费前缀。原始时间严格递增，但同一个 raw event 生成的内部 committed samples 共享原时间与倾角/旋转；spacing 按原 processPoint 先以 raw 映射压力一次确定，recover lane 仅每 raw event 检查一次。原直接 sampler/低压原 oracle 保持。
- 原生 RoundBrushConfig 增加 Basic smoothing 共享按钮，只 Pointer 可启用、默认 Windows desktop none；WinTab 即使接到旧 Pointer preset 也明确禁用，native context 不经过这个平滑器。配置版本与整个 brush recipe 一起冻结；logical_zoom 倒数是旧 logical screen→document 比例，独立于DPI，geometry fence与下一笔配置更新衔接，held 笔的旧尺度与开关不变。signed smoothed dab 支持有限边缘外坐标，bin/GPU按画布裁切；原 raw 入场边界不改变。实际 brush preview/current final 同一 planner，不创建第二 owner 或永久尾巴。
- 真实旧 ToolSmoothingSession 独立 oracle 6 条（快拐角、dwell、缩放/稳定、零 leash、tiny tap、长 carry）468 committed/terminal samples 的位置/压力/phase/事件时间与 Rust 逐点 1e-7 内一致。实际旧 useBrushRenderer 的完整 stamp oracle 扩至10轨迹/118 dabs（包括 raw spacing、low pressure、边缘），此前7条原字节无变；Rust 参数 2e-6 内，原 direct 7轨迹/36 dabs +8 segment 保持。CPU 测试 held recipe/逻辑缩放、WinTab拒绝 Basic、控制预算失败恢复前缀。
- RTX5090 实际 GPU smoothing held38→terminal57 dabs，两轮524288 channels max_abs_error .00024378，负边缘裁切且 prefix不倒退。真实 Slint 独立 peer 原11参数后点击 Basic（第12项、config rev14），实际隐窗口 Pointer两笔、选中层/原base/恢复 rev4、524288 F16 bytes RGB×alpha 核对通过；旧默认无平滑 Pointer、WinTab-mode 合成低压、PSD8三层、SUTR复开、Reference WinTab、gallery及旧 GPU 回归均过。未开启可见程序/实体 context，无真实 Wacom 手感、物理Present或低延迟证据。
- Windows 118 workspace、pnpm verify:standard 2272 passed/1 skipped/8 todo、default/GPU/recovery/copy/Slint strict Clippy、Slint build/test、audit/diff 通过；证据 artifacts/v2/native-slint/leash-smoothing-proof-20270101-2037，锁177/524、累计 debug cache7224MiB，不代表发包体积，不清用户缓存。下一步实际旧 brush tip texture 与采样/spacing/遮罩，以及 legacy .sutu 兼容、产品工具和 UI；不提前邀人验证。
