# 桌面级专业绘图软件：架构与核心协议设计文档（v2.2）

> **目标平台**：Desktop Only，Windows 优先（架构保留向 macOS 扩展能力）  
> **设计基调**：Native-First 无头引擎 × 可验证稀疏瓦片 GPU 管线 × Blender 式声明式热更新 UI × AI Agent 原生驱动  
> **参考需求**：桌面级专业绘图软件需求文档（及既有工程演进议题 `#250`–`#254`）  
> **版本状态**：v2.2（已定稿；完成 Codex `gpt-6.3-astra` High 对抗性评审修复全部 7 P0 + 8 P1，并完整整合图层多选、三方资产复用映射及 `#250`–`#254` 交互与插件化边界）

---

## 1. 总体架构原则与不可退让边界

1. **热路径原生直通，冷路径解耦热更新**
   - 笔输入采样与去重、画布合成、笔刷光栅化、光标轮廓、选区蚁行线、变形控制框与 **Pie Menu** 全部由原生 Rust 进程与原生 DXGI SwapChain 掌控。
   - 属性面板、图层树、笔刷编辑器、菜单栏、工作区布局运行在独立解耦的透明 UI 叠层，**改 UI 毫秒级热更新，不重新编译核心**；UI 卡顿或重启时，原生画布继续响应且提供兜底恢复入口。
2. **核心完全无头（Headless-First）与单写者序列化**
   - 引擎不依赖任何 UI 框架。原生画布、解耦 UI、WASM 插件、CLI 与 AI Agent（MCP）通过同一套 **Command / Schema 协议** 接入单写者提交序列器（Single-Writer Commit Sequencer），杜绝并发写覆盖。
3. **单一事实来源（Single Source of Truth）**
   - 状态由自描述 Schema（类 Blender RNA）定义，操作由带 `poll()` 守卫的 Operator 定义。顶部菜单、模糊命令搜索、快捷键管理器、Pie Menu、多语言与 AI 工具集均由同一注册表派生，**消除“只能靠快捷键触发的隐藏功能”**。
4. **严格区分“交互预览”与“权威像素真值”**
   - `Mip0` 全分辨率瓦片是文档唯一权威像素来源；任何降采样快速预览都独立隔离、永不反向污染主图层，并在发布、取色、导出或依赖读取前通过显式一致性屏障同步。
5. **诚实的性能与资源边界**
   - 所有性能目标均绑定显式硬件预算、缩放条件、笔刷执行等级与实测 P95/P99 指标，不依赖“任意层 `O(1)`”或“永不 OOM”等不成立假设。
6. **商业友好许可与清晰 Crate 边界**
   - 避免传染性 GPL 核心依赖；格式解析与混合参考算法保持零 UI/GPU 依赖，通过真实 Photoshop 语料库进行像素级回归对拍。

---

## 2. 系统分层、三层 DirectComposition 合成与输入仲裁

### 2.1 三层 DirectComposition 视觉树（解决 Pie Menu 遮挡与穿透冲突）
透明 WebView2 的视觉透明度**不会**自动定义 Windows 输入穿透区域，且将 Pie Menu 放底层会被停靠面板遮挡。因此采用 **三层 DirectComposition Visual 树** + **宿主统一命中测试**：

```mermaid
flowchart TB
    subgraph WinHost["Windows 原生主进程 (Rust Native Host)"]
        direction TB
        MsgPump["窗口所属线程 (Win32 STA 消息泵)\n同步即时拷贝 WM_POINTER 历史包 / WinTab 包\n统一命中测试 & 指针归属锁 & 焦点/快捷键仲裁"]
        Engine["Headless Core Engine\nSingle-Writer Sequencer · Artboards · Layer DAG\nRNA Schema · Scoped Transaction · Tile CoW"]
        Paint["极限绘画子系统\nCurve Stroke · 三类笔刷执行等级\nSub-Tile Compute · Authoritative Mip0 + Preview"]
        Color["双路径色彩管理管线\nWorking/Blend/Display/Export 四空间分离\nACM/scRGB 白点对齐 & SDR ICC 3D LUT"]
        IO["持久化与格式层\n.sutu 双 Superblock 增量块存储 + 安全 GC\n纯 Rust Format IR (PSD/PSB/ABR/PAT)"]
        Ext["安全扩展与 AI 网关\nWASM (Fuel/Epoch/Mem) · WGSL TDR 防护\n内置 MCP Server (版本化写入 + 共享内存通道)"]
    end

    subgraph DComp["Windows DirectComposition 三层 Visual 树"]
        direction TB
        TopVisual["顶层 NativeOverlayVisual (原生 DXGI)\n笔刷光标 · 实时 Pie Menu · 拒画提示气泡"]
        MidVisual["中层 WebView2CompositionVisual (透明解耦 UI)\nICoreWebView2CompositionController · 面板/菜单/资产库"]
        BotVisual["底层 NativeCanvasVisual (原生 DXGI 16F)\n多画板画布 · 选区蚁行线 · 变形控制框"]
    end

    MsgPump -->|"无锁 SPSC RingBuffer (笔输入)"| Engine
    MsgPump <-->|"带版本号的热区表 & SendPointerInput"| MidVisual
    Engine <--> Paint
    Paint --> Color --> BotVisual
    Paint --> TopVisual
    Engine <--> IO
    Ext <-->|"Operator + ExpectedRev"| Engine
    MidVisual <-->|"轻量二进制 IPC + State Diff"| Engine
```

### 2.2 命中测试、指针锁定与键盘焦点仲裁协议
1. **宿主统一命中测试（不依赖不可靠的跨进程 `WM_NCHITTEST`）**：
   - 前端 UI 层在布局/窗口缩放变更时，异步向宿主发布带单调版本号与 DPI 变换矩阵的**交互热区列表（Interactive Rects）**。
   - 宿主在指针按下（`Down`）瞬间完成命中判定并**锁定该指针流归属**（画布 vs WebView2 `SendPointerInput`）直至抬起/取消，彻底杜绝拖拽滑块拖出面板误落笔或画到面板边上断笔。
   - 若前端 UI 无响应/崩溃，宿主回退到最后有效热区并允许原生快捷键重启 UI 进程，画布绘画不中断。
2. **Z-Order、Pie Menu 模态权与原生拖拽调参 HUD（Native Drag-HUD，吸收 `#250`）**：
   - Pie Menu、实时光标与瞬态拖拽 HUD 全部渲染在**顶层 `NativeOverlayVisual`**，即使靠近停靠面板呼出也不会被遮挡；Pie Menu 激活期间取得模态输入权。
   - **右键拖拽笔刷尺寸对齐滑条 HUD**：进入右键左右拖拽调笔刷尺寸状态时，在光标下方（靠近底边自动向上翻转）绘制圆角黑底轻量滑条，**直接复用引擎 RNA `brush.active.size` 唯一数值映射曲线**（与工具栏滑条 100% 同尺度，不维护第二套映射）。激活首帧按当前尺寸归一化位置 `t` 反算轨道起点 `trackStartX = cursorX - t * trackWidth`，使滑块中心与激活光标 X 严格对齐、**首帧零跳值**；拖拽期间轨道固定、滑块与画布光标及工具栏实时同步，靠边可见性修正不得引发尺寸跳动；松开/取消/失焦立即隐藏，**零指针拦截、零常规绘制热路径开销**。该机制抽象为通用 Native Drag-HUD，后续硬度/不透明度/流量拖拽复用同一协议。
3. **显式键盘与焦点优先级链**：
   `活跃文本输入框 / 系统 IME 组合窗` > `Pie Menu / 模态工具确认键` > `工具临时修饰键 (Space/Alt/Shift)` > `应用全局快捷键`。

---

## 3. 数位板原生输入协议与 Curve-Native 笔触内核

### 3.1 Windows 线程安全数位板管线
> 关键约束：`GetPointerPenInfoHistory` 绑定在窗口所属线程最近取出的那条消息上，读下一条消息后即失效，且返回数组为**时间倒序**；WinTab 与 Windows Ink 并存若不排他锁定会导致双倍落笔。

- **同步拷贝 + 异步消费**：窗口所属线程在收到 `WM_POINTER*` 或 WinTab 包时**立即同步拷贝全部历史点、反转恢复时间正序、去重并打单调时间戳**，再推入无锁 SPSC RingBuffer 给高优先级笔触引擎消费，绝不跨线程延后读取 OS 历史队列。
- **单设备单后端排他锁定**：按设备/笔会话锁定唯一驱动后端（WinTab 1.4 或 Windows Ink），支持用户按硬件偏好切换并拦截重复合成鼠标消息。
- **完整性与边界状态机**：
  - 严格实现 `Idle -> Hover -> Down -> Capture -> Move -> Up / Cancel`；
  - 完整处理 `WM_POINTERCAPTURECHANGED`、窗口失焦/`Alt+Tab`、`WTEnable`/`WTOverlap`、跨 DPI 显示器（`WM_DPICHANGED`）、队列溢出丢包告警、笔尖/橡皮端切换；
  - 根据硬件有效标志位和设备物理量程归一化压感，严格区分**“设备无压感能力”**与**“合法 0 压触碰”**；所有坐标先统一至物理像素，再经带版本号的视口逆变换进入文档坐标系。

### 3.2 Curve-Native 笔触内核
绘制中的每一笔原生构建为参数化 `StrokeCurve`（控制点、切线 + 独立属性通道：`pressure / tilt_x / tilt_y / rotation / velocity / timestamp`），冻结关联的 `brush_version`、`rng_seed`、`global_stamp_seq_start`、`selection_rev` 与 `base_doc_rev`：
- 统一支撑实时平滑（One-Euro + 弦拉平滑）、收笔曲线拟合、一键转可编辑 Spline、非破坏更换笔刷重算、后台精确 Mip0 重算以及 AI Agent 矢量曲线绘制。

---

## 4. 极限渲染引擎：`15000×15000`、`5000px` Dual Brush 与内存治理

### 4.1 瓦片数学现实与动态预算治理（消除“永不 OOM”幻觉）
先明确硬性规模基准（`256×256` 瓦片，`RGBA16F` = `512 KiB/块`）：
- `15000×15000` = `59×59` = **3,481 块**；单个全满密集图层 `Mip0` 约 **1.70 GiB**，含 `Mip0–6` 金字塔约 **2.27 GiB**。
- `5000×5000` 方形笔刷最坏跨格对齐覆盖 `21×21` = **441 块**；单份 `Mip0` 占 **220.5 MiB**，若旧版 + 新版 + 精算暂存同时驻留，瞬时峰值可达 **661.5 MiB**。

**三级预算池与治理策略**：
1. **L1 VRAM 分片纹理池 + 页表**：实时调用 `IDXGIAdapter3::QueryVideoMemoryInfo` 监听 OS 显存预算，硬性保留**当前活跃笔触、视口合成、Undo 热区、设备恢复**四块安全水位，不搞无界分配。
2. **L2 RAM 缓存（LZ4 压缩冷热分层）与 L3 NVMe 溢写**：设明确容量上限与后台溢写速率上限；当显存/内存/精算积压触及阈值时，触发显式**背压（Backpressure）、降级预览或安全拒绝**，绝不静默 OOM 闪退。
3. **区分“可见性裁剪”与“依赖驻留”**：屏幕外 Artboard 允许降级显示资源，但若正被跨画板引用、全局调整层或 MCP 异步任务引用，其权威数据须保持引用钉住（Pinned），不可盲目驱逐。

### 4.2 笔刷三类执行等级与 Sub-Tile 寄存器 Compute 模型
> 修正 v1.0 两大硬伤：① 单 Tile `512 KiB` 无法装进 `wgpu` 默认 `16 KiB` Workgroup 共享内存；② 湿混/抹涂存在前后 Stamp 邻域写后读依赖，无法无序并行。

**1. 笔刷 Modifier 三类执行等级（Execution Classes）**：

| 执行等级 | 典型笔刷 | GPU 调度模型 | 性能承诺边界 |
| :--- | :--- | :--- | :--- |
| **Class A：无状态盖章** | 常规笔刷、Dual Brush、纹理、散布、颜色动态 | **全局 Stamp 序号稳定排序** + 子块分桶单 Pass Compute（寄存器累加） | 最高性能；支持实时交互预览与后台 Mip0 精算 |
| **Class B：邻域只读采样** | 边缘感知纹理、高度图采样 | 声明读取半径 + 自动补齐 Tile Halo 后并行 Compute | 随采样半径增加带宽开销 |
| **Class C：状态反馈** | 湿混、涂抹（Smudge）、颜料拖拽（Mixer） | **有序时间步 + Ping-Pong 双缓冲 + 显式依赖屏障**；笔尖携色状态独立持久化 | 保证跨 4 瓦片交点正反方向零断色；帧率随直径/间距阶梯受控，不伪造 `5000px @ 120fps` |

**2. Sub-Tile 分块与寄存器累加（针对 Class A `5000px` 笔刷）**：
- `256×256` 瓦片内部细分为 **`8×8` 或 `16×16` Sub-Tile Workgroup**；
- 仅将与该 Sub-Tile 相交的 Stamp 索引加载进共享内存（严格控制在 `<= 16 KiB`），**单像素累加全程留在线程寄存器**，按全局 Stamp 序号顺序混合主笔尖与 Dual 副笔尖，单批执行完毕后写回显存；
- 针对极小间距（如 1% 直径）+ 高速大笔刷引发的 Stamp 组合爆炸，设置单批长度上限与可配置的**最小物理间距保护/自适应步进**，并在 M1 通过真实 GPU 档位测试验证 `8.33ms`（120fps）P95/P99 帧预算。
- **异步队列务实实现**：标准 `wgpu` 不直接暴露双硬件异步 Compute 队列，M1 阶段明确采用“主队列微时间片分帧提交 + 预算控制”，仅在性能实测确认成为瓶颈时，通过后端 Trait 抽象层在 Windows 下沉至原生 DX12 Async Compute Queue 互操作。
- **正交画布投影接口（Canvas Projection Hook，吸收 `#253`）**：
  - 将“坐标环绕 / 球面投影”（如 2:1 全景水平无缝环绕与 Skysphere 3D 投影）抽象为核心笔刷/合成管线的轻量正交映射接口（默认平面画布为 Identity 零开销直通），**不再为特定画布模式复制多份重复笔刷 Shader**；模式入口、预设与 3D 球面相机预览窗拆为可禁用内置插件（见第 7.5 节）。

### 4.3 `Mip0` 权威真值协议与无跳变预览
> 修正 v1.0 硬伤：直接在 `Mip2` 盖章两次与 `Mip0` 盖章后降采样在噪点/Dual Brush/半透明叠色上**数学不等价**（例如 4×4 区域内覆盖相同 8 像素的二值噪点笔尖连盖两次：权威 Mip0 降采样 Alpha = `0.5`，直接在 Mip2 连盖两次 Source-Over = `0.75`）。

- **`Mip0` 是唯一权威结果**：全分辨率瓦片为唯一持久化与下游计算基准。
- **独立 Preview Overlay（不污染主层）**：当大笔刷缩放绘制来不及单帧算完所有 `Mip0` 瓦片时，实时路径仅把快速预览写入**独立的临时 Preview Layer** 供视觉即时反馈；一旦后台精算任务按冻结的 `(brush_ver, rng_seed, stamp_seq, selection_rev, base_doc_rev)` 算完全部关联 `Mip0` 瓦片及邻域 Mip 重建后，通过 **GPU Fence + 不可变瓦片页表原子切换** 一次性发布并撤除 Preview，消除移动接缝。
- **一致性屏障（Consistency Barrier）**：在视口放大超过当前预览精度、执行吸管取色、导出图像、或下一笔为依赖画布读取的 Class C 笔刷/选区计算前，强制等待未发布 `Mip0` 完成或显式收敛。

### 4.4 依赖感知 DAG 子树缓存（替代不成立的“任意层 `O(1)`”）
- **为什么不是任意层 `O(1)`**：如果活跃层上方存在非线性调整层（如 Curves `f(x)=x²`）、`Pass Through` 组、剪贴蒙版链或 `Blend If`，上方结果依赖正在变化的底图，无法烘焙成普通静态 RGBA 图像做仿射叠盖。
- **正确模型（Dependency-Aware DAG Caching）**：
  - 图层树编译为显式 Compositor DAG，按节点对背景的依赖分类：
    - 活跃层下方静态子树可高度合并为 `BelowCache`；
    - 活跃层上方仅对**可证明背景无关的连续普通透明子树**做预合成折叠；遇到非线性调整层、穿透组、剪贴链、特殊混合则保留显式依赖边，仅沿脏 Tile 区域向上传播重算。
  - 缓存键包含 `(input_rev, mask_rev, blend_space, params_hash)`；性能验收按**“脏区 Tile 数 × 活跃非线性依赖链深度”**量化评估。

---

## 5. 文档模型、分级事务隔离与可恢复持久化

### 5.1 Artboard 多画板与人机并发隔离模型
> 修正 v1.0 硬伤：仅靠 `base_doc_rev` 在 Modal 工具（液化/变换）期间遇到 AI Agent 并发写入另一层时，Cancel 会吞掉已提交修改，Apply 会静默覆盖他人编辑；仅记录脏 Tile ID 也无法撤销图层排序、参数、画板变换与配置改动。

- **双历史域分离**：
  1. **Document History**：基于不可变文档根 + 完整操作 Delta（同时涵盖像素 Tile 变更、图层树/画板结构变更、调整层参数、选区与蒙版）；
  2. **Global Config History**：独立管理笔刷预设、快捷键、UI 布局等全局配置变更，不污染画布撤销流，但同样支持回滚。
- **图层多选与批量原子操作模型**：
  - 每个 Artboard 显式分离维护 `LayerSelection { primary_active: Option<LayerId>, selected_ids: OrderedSet<LayerId>, anchor_id: Option<LayerId> }`，支持 `Ctrl` 点选、`Shift` 范围连选与跨层级选择（自动规避“同时选中父组与子层”导致的重复变换/重复删除）。
  - **批量原子提交（1 步 `Ctrl+Z` 整体撤销）**：所有多选操作——**批量合并（`layer.merge_selected`）、批量删除（`layer.delete_selected`）、批量成组（`layer.group_selected`）、批量修改混合模式/不透明度/填充度/可见性/锁定、批量拖拽重排、以及多图层联合自由变换（`ModalSession.target_ids = selected_ids`）**——统一折叠为单一原子 `MainCommit`。
  - **RNA 属性多值态（Mixed State）**：当所选图层的混合模式或不透明度不一致时，`ui.prop` 自动进入 `Mixed` 显示态；修改后统一原子写回所有有效目标层（不支持某属性的层自动跳过并汇报，不报错中断）。
  - **多选与 MCP 联动**：AI Agent 写接口原生接受 `layer_ids: Vec<LayerId>` 批量执行；单层绘制与多选冲突由第 7.2 节守卫链明确拦截提示。
- **单写者提交序列 + `ModalSession` 隔离协议**：

```mermaid
stateDiagram-v2
    [*] --> Normal: 常规编辑 (单写者提交，递增 doc_rev)
    Normal --> Normal: 人类/Agent 提交 -> 校验 expected_rev -> 压入 MainHistoryStack

    Normal --> ModalActive: 进入需要 Apply 的工具 (自由变换/液化/样条编辑)\n创建 Session { target_ids, base_rev, read_set, write_set, preview_branch, SubHistoryStack }
    ModalActive --> ModalActive: 工具内操作 -> 压入 SubHistoryStack\nCtrl+Z 仅回退工具内步骤
    ModalActive --> ModalActive: 并发外部提交 (如 Agent 改不相交图层)\n若与 read/write_set 冲突 -> 返回 Busy/Conflict\n若互不相交 -> 允许推进主文档根，Session 标记待 rebase

    ModalActive --> Normal: Cancel -> 仅丢弃 preview_branch，绝不回滚外部已提交修改
    ModalActive --> Normal: Apply -> 基于最新 doc_rev 校验/rebase，CAS 原子提交单一 MainCommit
```

- **边界规则明文化**：进入模态工具期间若用户尝试切换 Artboard、删除目标层或热重载相关插件，按明确策略触发提示（`Apply / Cancel / 挂起会话`）；Undo 后新分支提交与迟到异步任务（通过 `doc_rev` / `session_id` 校验自动丢弃过期结果）纳入必测用例。

### 5.2 `.sutu` 块存储：双 Superblock 原子提交、并发写锁与安全 GC
原生格式采用 **Content-Addressed Chunk Container（追加式数据块 + Zstd/LZ4 块压缩）**，补全完整数据库级持久化协议：
1. **原子提交协议（Crash-Safe）**：
   - 文件头包含 **双 Superblock（Slot A / Slot B）**，记录单调递增 `generation`、指向最新版本化 `Manifest`（涵盖全部元数据、图层树、Artboard 与 Tile 页表，绝不漏掉纯元数据修改）以及 `BLAKE3 / CRC32C` 强校验和。
   - **两阶段落盘**：① 追加写入新数据块与新 `Manifest` 块并执行 `FlushFileBuffers`；② 交替覆写较旧的 Superblock Slot 并再次 `FlushFileBuffers`。任一阶段断电或磁盘满（`ENOSPC`），重开时自动回退至上一个校验完整的 Superblock 根。
2. **并发写锁与保存合并**：
   - 每个打开的 `.sutu` 文件持有独占写锁（防双进程写坏）；短时间多次触发保存自动按最新 `doc_rev` 合并（Coalesce），杜绝后台保存乱序倒写。
3. **安全引用标记 GC、WAL 与可选备份策略分层（吸收 `#254`）**：
   - GC 必须对 **`CurrentRoot` ∪ `CrashRecoveryWAL` ∪ `ActiveUndoStack` ∪ `InFlightSnapshots`（后台保存 / MCP 读取）** 做全量可达性标记后，才可按代回收或后台整理（Compaction），杜绝误删在途快照引用块。
   - 崩溃恢复 WAL 单独定义已确认操作边界、Schema 版本重放兼容性与安全截断规则；纳入断电/盘满/坏块/双进程故障注入测试。
   - **核心恢复与可选备份插件硬边界**：保障数据安全的提交确认、WAL、启动恢复、退出阻止、最低安全恢复点保护与只读 Checkpoint 索引**必须留在核心且不可卸载**；可选的历史版本保留策略、定时备份计划、外部目标备份与历史浏览 UI 拆为可禁用内置插件，**禁止插件直接操作底层数据库/WAL 或删除核心恢复点**，且插件备份失败绝不阻断正常保存。

---

## 6. Windows 广色域色彩管理与 Photoshop 生态兼容

### 6.1 四空间分离与 Windows 双路径输出（杜绝重复校色与白点割裂）
> 修正 v1.0 硬伤：Windows 开启 Advanced Color / ACM / HDR 时，系统自身会执行显示器 ICC 映射，若应用层再对 scRGB 套一次显示器 ICC 3D LUT 会造成**双重校色**；且 HDR 下 scRGB `1.0 = 80 nit`，未按系统 SDR 内容亮度缩放会导致画布白色与 WebView2 UI 白色亮度明显割裂。

严格分离四个色彩域：**`WorkingSpace`**（文档编辑空间）、**`BlendSpace`**（混合计算空间）、**`DisplayOutputSpace`**（窗口显示空间）、**`ExportSpace`**（导出目标空间），Windows 显示端按 OS 模式自动走双路径：

| Windows 显示模式 | SwapChain 配置 | 色彩转换职责 | 白点与 UI 对齐策略 |
| :--- | :--- | :--- | :--- |
| **路径 A：Advanced Color / ACM / HDR 开启** | `R16G16B16A16_FLOAT` + `DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709` (scRGB) | 引擎仅将 `WorkingSpace` 转为线性 scRGB；**禁止再套显示器 ICC**，交由 Windows DWM / 系统色管执行面板映射 | 查询 `DISPLAYCONFIG_SDR_WHITE_LEVEL`，将 SDR 画布乘以 `sdr_nits / 80.0`，使画布白色与 WebView2 白色完全一致 |
| **路径 B：传统非 ACM 的 SDR 模式** | `R10G10B10A2_UNORM` / `R8G8B8A8_UNORM` | 引擎读取目标显示器 ICC（`moxcms`/`lcms2`）生成 GPU `33×33×33` 3D LUT 执行设备映射 | 与传统 SDR 桌面一致；色轮/取色器共用同一校准链路 |

- **动态监听与取色语义**：实时响应显示器切换、跨屏拖动（按窗口主覆盖显示器切换配置）、系统 ICC 与 SDR 亮度变更；**文档吸管**直接采样权威 `WorkingSpace` 像素，**屏幕外部吸管**单独执行逆显示变换。

### 6.2 Photoshop 生态兼容（Format IR + 兼容矩阵 + 行为回归）
> 修正 v1.0 过满措辞：`RGBA16F`（10-bit 尾数）不能无损表示所有 16-bit 整数值，CMYK+Alpha 装不进四通道 RGBA，图层结构变更后盲目回写未知 PS 附加块会破坏关联。

1. **格式中间模型（Format IR）与渲染分离**：
   - `core-formats`（纯 Rust，零 UI/GPU 依赖）保留原始 PSD/PSB 的色彩模式（RGB/Grayscale/CMYK/Lab）、位深（8/16/32）、嵌入 ICC、64 位 PSB 长度与 RLE 差异。
   - **明确四级兼容矩阵**：① **无损透传**（未改动的原始通道与依赖锚点完好的未知附加块）；② **完整可编辑**（RGB 8/16/32、图层组/Pass-Through、剪贴蒙版、基础调整层、全部混合模式含 `Fill Opacity` 8 种特殊响应及工具级 `Behind`/`Clear`/`Dissolve`）；③ **烘焙降级**（如暂未原生支持的复杂矢量文字/部分 Layer Effects，导出前明确提示用户）；④ **拒绝/告警**（避免静默损毁原文件）。
2. **ABR / PAT（Pattern）行为级规格**：
   - 建立版本化 ABR 与 `.pat`（Photoshop Pattern）解析与导出规范，明确笔刷 Modifier 执行顺序、参数单位、纹理相位与伪随机源；**无法由 ABR 表示的自定义扩展属性在导回 ABR 时显式报告损失**，同时完整保留原生预设。
   - 用固定曲线轨迹、压感序列对比真实 Photoshop 输出做笔迹回归，并用真实 PSD 语料库分位深规定 CPU 参考核 vs GPU 输出的像素误差上限。

---

## 7. Blender 式声明式 UI、四类调整层与全链路插件沙箱

### 7.1 声明式 UI + 专业控件扩展（`ui.custom` Escape Hatch）
保留 Blender 式极薄声明式优势（AI Agent 写面板/插件极快、秒级 HMR、全 `ui.prop` 原生支持精密拖拽/吸附/数学公式），同时补齐复杂交互控件缺口：
- **基础声明式原语**：`ui.prop` / `ui.operator` / `ui.section` / `ui.row` / `ui.pie_sector` 覆盖 80% 参数面板、菜单与 Pie Menu；所有 Operator 必须声明 `menu_path`、`context_scope`、`search_aliases`、`i18n_key`、`tooltip_key` 与默认快捷键冲突检测。
- **版本化 `ui.custom` 扩展接口**：专门承载色轮/色域图、色调曲线编辑器、实时笔尖/双笔刷预览、虚拟化大数据量图层树拖拽排序与画板大纲——提供增量状态订阅、原生 GPU 渲染表面嵌入句柄、独立命中测试及标准 **`begin / update / commit / cancel`** 交互事务生命周期。

### 7.2 精准“拒画诊断”（消除大笔刷边缘扫入误判）
> 修正 v1.0 误判：不能仅因为落笔中心在选区外就一刀切拦断笔触，否则会破坏“用大笔刷从选区外扫入边缘上色”的高频专业画法。

将守卫诊断拆分为两类：
1. **静态硬拦截（`PollResult::Blocked`）**：落笔前即阻断（图层锁定、图层隐藏、当前选中调整层/图层组、**当前处于多选图层状态**、画板未激活等），立刻高亮目标图标并弹出轻量修复气泡（例如多选时提示：`已选中 N 个图层，无法同时直接绘制 · [仅保留主选中层]`）。
2. **动态零覆盖诊断（`StrokeDiagnostic::ZeroEffectiveCoverage`）**：落笔在选区外时**不强制截断起笔**，允许笔刷外圈扫入或滑动进入选区；仅当整笔抬起或持续拖动一定距离后，实际落在选区/蒙版有效区域内的像素覆盖率为 `0`（或笔刷不透明度为 `0`）时，才闪烁选区轮廓并弹出提示：`当前在选区外绘制 · [Ctrl+D 取消选区]`。

### 7.3 四类声明式非破坏性调整图层（替代简陋的 `affects_padding`）
调整图层包（`manifest.toml + shader.wgsl + locales/*.ftl`）按**算子数学类型**严格声明，确保 Render Graph 正确调度与缩放一致：

| 算子模板 (`kind`) | 典型调整图层 | Render Graph 调度契约 |
| :--- | :--- | :--- |
| `pointwise` | 色阶、曲线、HSL、色彩平衡、3D LUT | 零扩边逐像素执行，可与相邻同类算子自动 Shader Fusion 合并 Pass |
| `coordinate_dependent` | 空间渐变填充、径向暗角、程序化噪点 | 注入权威画板归一化坐标与像素尺寸，防止跨 Tile 接缝 |
| `neighborhood` | 胶片光晕、锐化、高斯/方框模糊 | 声明 `footprint_fn(params)`、边缘模式（Clamp/Mirror/Transparent）、多 Pass 可分离序列与最大半径预算 |
| `global_reduce` | 自动色阶、全图直方图均衡 | 先在稳定权威源上做版本化缓存归约，再逐像素应用——**彻底杜绝画面随视口缩放闪烁** |

- **插件热重载兼容**：调整层插件升级或热重载时，历史记录与旧文档通过版本号或烘焙快照保底可重放。

### 7.4 插件安全沙箱与 Windows TDR 故障恢复
- **WASM Component 沙箱（`wasmtime` + WIT）**：强制配置 `fuel` / `epoch` CPU 时间片中断、线性内存硬上限、宿主 API 速率配额、格式解压尺寸/解压比上限（防炸弹图）。
- **UI 插件隔离**：第三方 UI 插件运行在独立 Origin 与受限消息桥中，禁止直接访问主界面特权状态。
- **WGSL 算子防护与 GPU `DeviceLost / TDR` 恢复**：对自定义 WGSL 做绑定数/循环静态检查与单次派发工作量分片限制，避免触发 Windows 2 秒 TDR；若仍发生驱动重置，自动标记故障插件隔离，并基于 L2 RAM / WAL 重建 VRAM 瓦片池、恢复未提交笔触现场。

### 7.5 内置可禁用官方插件分层清单（吸收 `#251`–`#254`）
为防止核心臃肿，以下高阶能力从第一天起即按“核心最小底座 + 可禁用内置插件”分层设计，禁用后**零后台网络/热路径开销且绝不删除或锁死既有文档数据**：

| 官方内置插件 | 核心保留最小能力 | 插件承载部分与禁用降级契约 |
| :--- | :--- | :--- |
| **AI 生图工作流（`#252`）** | 宿主持有受保护 **Credential Vault**（凭据引用 ID、日志脱敏）+ 受控快照读/新图层事务置入接口 | 生图面板、各供应商适配器、提示词与参数预设全放插件；异步作业强绑定 `(doc_id, expected_rev, target_id, job_id)`，**等待期间切文档/删目标层/禁用插件时严禁迟到写入**；置入失败不留空层，成功一步原子撤销；禁用后零网络请求 |
| **增量备份与历史管理（`#254`）** | 双 Superblock 原子提交、WAL 崩溃恢复、最低安全恢复点、退出仲裁、只读 Checkpoint 索引 | 版本保留策略、定时/外部备份调度、历史列表浏览与恢复预览 UI 放插件；插件无权直删核心恢复点，备份失败不阻断保存，禁用后历史数据仍可读 |
| **Artboard 工作区管理 UI（`#251`）** | 统一无限场景树 `Workspace -> Vec<Artboard>`、画布渲染、历史与 `.sutu` 持久化（单画布即 1 个 Artboard，无双渲染器水合） | 多画板卡片总览、画板布局/模板管理与批量导出工作区 UI 放插件；禁用后回归极简单画布体验，不删除已有画板数据且支持随时重新启用 |
| **Skysphere 天空盒模式（`#253`）** | 轻量正交 Canvas Projection Hook、基础平面像素存储与元数据透传 | 2:1 全景预设、模式入口、3D 球面相机预览窗与交互控件放插件；禁用后自动降级为标准 2:1 平面图查看、编辑与导出，绝不静默破坏原像素与文档类型 |

---

## 8. AI Agent 原生架构（版本化 MCP + 大图数据通道 + 安全边界）

内置本地 **MCP Server（Streamable HTTP / Windows Named Pipe + Headless CLI）**：

1. **版本化读写与乐观并发控制**：
   - 读接口（`doc.inspect_tree` / `canvas.read`）始终返回 `{ snapshot_id, doc_rev, selection_rev, canvas_transform, icc_profile, pixel_format }`。
   - 写接口（`brush.patch` / `layer.set_adjustment` / `canvas.push_image` / `canvas.paint_curves`）强制携带 **`expected_rev`、`target_id`、`idempotency_key`** 并以原子批次提交；**人类活跃笔触永远享有最高优先级**，若与正在进行的编辑冲突，显式返回 `Conflict / Busy` 或按策略写入独立 `AI Result` 新图层，绝不静默覆写。
2. **高性能大图数据通道（拒绝 Base64 炸内存）**：
   - 针对 `15000×15000` 大画布，提供 **ROI 区域原精度裁剪** + **分块二进制流 / 短期共享内存句柄（Shared Memory）或本地临时文件句柄** 传输，附带带宽配额、内存预算与 `cancel_token`，既不阻塞用户绘画也不撑爆 JSON 通道。
3. **传输与权限安全边界**：
   - Streamable HTTP 严格绑定 `127.0.0.1`、强制校验 `Origin` 头与本地 Bearer Token；Named Pipe 配置当前用户专属 ACL。
   - 权限按文档、图层资源与操作类别分级（只读 / 需用户确认 / 自动放行），**严格禁止通过配置写入接口修改自身权限（防自我提权）**；History 面板明确标注 `AI: <操作描述>`，支持一键撤销。

---

## 9. 推荐仓库结构与分阶段验证路线

### 9.1 Workspace 结构
```text
app-root/
├── crates/
│   ├── core-schema/       # RNA 属性、Operator、Poll/Diagnostic 契约、版本化 Schema
│   ├── core-formats/      # 纯 Rust Format IR：PSD / PSB / ABR / PAT（零 UI/GPU 依赖）
│   ├── core-tile/         # 256×256 稀疏瓦片 DAG、预算池、CoW 历史、分级事务、.sutu 双 Superblock 持久化
│   ├── core-color/        # 四空间色管、ICC->3D LUT、全量 PS 混合 CPU 参考实现
│   ├── core-paint/        # Curve 笔触内核、三类执行等级笔刷管线、Dual Brush 规格
│   ├── core-gpu/          # wgpu(DX12) Sub-Tile Compute、Mip0 权威发布、DAG 依赖缓存、TDR 恢复
│   ├── core-engine/       # 无头文档内核、单写者提交序列器、Artboards、并发仲裁
│   ├── core-plugins/      # WASM (Fuel/Epoch) 宿主 + 四类 WGSL 声明式调整层加载器
│   ├── core-mcp/          # 内置版本化 MCP Server、共享内存/ROI 通道与安全鉴权
│   └── host-windows/      # Win32 STA 输入泵、三层 DComp、双路径色管、WinTab/WM_POINTER、WebView2 桥接
├── ui/                    # 完全独立的前端解耦 UI 工程（TS + HMR，改 UI 不编译 Rust）
│   ├── shell/             # Blender 式声明式解释器 + ui.custom 扩展容器 + 交互热区同步
│   ├── panels/            # 内置面板、菜单、快捷键管理器、Fluent 多语言 (.ftl)
│   └── sdk/               # 隔离 Origin 第三方 UI 插件开发包
├── plugins/               # 内置四类声明式调整图层与示例 WASM 插件
└── tests/
    ├── psd-corpus/        # 真实 Photoshop 导出语料与分位深像素回归对拍
    ├── perf-bench/        # 15000² + 5000px 分档位 P95/P99 帧率与延迟实测基准
    └── fault-injection/   # .sutu 断电/ENOSPC/坏块、TDR DeviceLost、人机并发冲突测试
```

### 9.2 分阶段实施与硬性验收门禁

1. **M1 · 原生底座与性能实证（先打穿所有 P0 技术雷区）**
   - 跑通 Win32 STA 同步输入拷贝（WinTab / WM_POINTER 排他状态机）+ 三层 DirectComposition 合成（含热区命中测试与 Pie Menu 顶层浮层）+ Windows ACM/scRGB 与 SDR 双路径色管；
   - 实现 Sub-Tile Compute、三类笔刷执行模型、Mip0 权威发布协议与 DXGI 动态显存预算池；
   - **验收门禁**：通过噪点笔尖 Mip 等价性反例测试、跨 4 瓦片湿混测试、多屏/HDR 白点一致性测试，并产出真实 GPU 档位下的 `15000×15000` + `5000px` Dual Brush P95/P99 帧耗时与延迟基线报告。
2. **M2 · 无头内核、分级事务、安全持久化与声明式 UI**
   - 落地 Artboard、单写者提交序列、ModalSession 隔离与分级撤销、`.sutu` 双 Superblock 原子持久化与安全 GC；
   - 跑通 `RNA + Operator + ui.custom + Fluent i18n` 与动态零覆盖拒画诊断；
   - 上线四类声明式 WGSL 调整图层模板及 DAG 依赖缓存。
   - **验收门禁**：通过 `.sutu` 全阶段断电/盘满/坏块/双进程故障注入测试、UI 热重载/崩溃恢复测试。
3. **M3 · Photoshop 生态与行为级回归**
   - 完成 Format IR（PSD/PSB/ABR/PAT）与兼容矩阵、全量混合模式（含 `Fill Opacity` / `Behind` / `Clear` / `Dissolve`）；
   - **验收门禁**：通过真实 Photoshop 导出语料的分位深像素对拍回归与固定轨迹笔刷行为对照。
4. **M4 · AI Agent 原生闭环与安全插件生态**
   - 上线内置版本化 MCP Server（`expected_rev` 并发仲裁、ROI/共享内存大图通道、ACL/Origin/Token 安全边界）；
   - 开放带配额的 WASM 沙箱、隔离 UI 插件 SDK 与 WGSL TDR 恢复机制。
   - **验收门禁**：通过人机同时作画/模态工具并发冲突压测、恶意解压炸弹与 TDR 恢复演练。

---

## 10. 现有资产复用与三方拼装策略（不整仓 Fork，收益最大化）

经对现有 `sutu` 仓库与开源 `storytold/photocraft`（MIT/Apache-2.0）进行实测代码盘点，最优落地方案是**“抽离 Sutu 零 Tauri 耦合的核心资产 + 拆用 PhotoCraft 的纯算法/PSD 模块 + 全新掌控 3 块原生护城河底座”**：

| 来源分类 | 具体模块与实测规模 | 复用与改造策略 |
| :--- | :--- | :--- |
| **直接平移自现有 `sutu`（零 Tauri 耦合）** | `src-tauri/src/abr/`（5,968 行）、`src-tauri/src/pattern/`（1,054 行）、`src-tauri/src/brush/`（2,110 行） | 直接抽入 `core-formats` 与笔刷资产库；比 PhotoCraft 更贴合专业绘画笔尖 LOD 与 PAT 需求 |
| **直接平移自现有 `sutu`（零 Tauri 耦合）** | `src-tauri/src/workspace/`（6,558 行，`.sutu` 块存储/Checkpoint）、`src-tauri/src/bridge/`（2,166 行，SHM/LZ4 传输） | 剥离 3 个 bridge 文件的 `tauri::` 绑定后，作为 `.sutu` 双 Superblock 持久化与 **MCP/UI 共享内存大图通道** 底座 |
| **改造复用自现有 `sutu`** | `src-tauri/src/input/`（3,072 行，WinTab/Krita v3 状态机）、`src/gpu/shaders/`（20 个 WGSL，4,862 行，含 Dual Brush/Wet Edge/Curves/Warp） | WGSL 直接迁入原生 `wgpu`（按第 4.2 节改造为 Sub-Tile 寄存器分桶）；输入补窗口线程即时同步反转 |
| **前端平移至解耦 UI 叠层** | `src/commands/`（2,106 行）、`CurveEditor` / `CurvesPanel` / `GradientEditor`（~3,224 行）、`src/i18n` | 直接充当新架构的 **`ui.custom` 专业控件** 与快捷键骨架 |
| **拆件借用 `photocraft`（MIT/Apache-2.0）** | `crates/psd` + `photocraft-corpus`（PSD/PSB 解析与真实语料回归）、`crates/algo`（Levels/HSL/LUT 等调色数学核）、`crates/compose`（PS 混合 CPU 参考实现） | 仅拆取纯算法与 Format IR，不复用其编译态 `egui` 界面与早期 alpha 渲染壳 |
| **必须全新自研的核心护城河** | ① `host-windows`（三层 DComp + 热区命中仲裁 + 双路径 ACM/SDR 色管）；② `core-gpu`（Sub-Tile Compute + Mip0 权威发布 + DAG 依赖缓存 + DXGI 预算池）；③ `core-engine` / `core-mcp` / `core-plugins`（单写者 + Apply 分级隔离 + 图层多选 + Blender 式 RNA/Operator 协议 + WASM/WGSL 沙箱） | 集中精力攻坚这 3 块决定软件天花板的原生基础设施 |
