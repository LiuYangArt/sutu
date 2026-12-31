# Sutu v2 候选架构 · AI-Native 与轻插件化桌面绘画平台

> 先执行 [Phase 0 验证清单](./phase-0.md)。Electron 仍需用 Windows、macOS 实机证明，本文的目标能力不代表当前版本已实现。

> **已对齐的 6 项核心设计前提**：
> 1. **Win / macOS 高度一致**：放弃 Tauri 双系统 WebView（WebView2 vs WKWebView），双端锁死同一版 Chromium + Dawn WebGPU，消除 Safari/WebKit 分裂（具体跨平台图形验收按色域与误差阈值分平台建基线）。
> 2. **手感已满意，拒绝过度工程**：不为了再抠 3~4ms 去折腾 CEF OSR、自研 Rust UI 或裸 DX12，但**硬性底线是迁移后手感与延迟（P50/P95/P99）绝不劣于现有 Tauri 基线**。
> 3. **UI 保持极速人机迭代**：保留 React + Tailwind + Vite 50ms HMR + Playwright 自动视觉验收。
> 4. **AI-Native 一等公民**：对标 Sculta，让外部 AI Agent（MCP / CLI）能安全读取画布、执行原子批处理并完成「截选区 → 外部生图 → 校验版本后羽化贴回新图层」闭环。
> 5. **厚核心 + 轻插件解耦**：核心渲染与文档稳定收敛，常规新功能以受信任轻插件形态免编译主程序热重载开发。
> 6. **封闭式 UI 原语体系**：先将高频界面元素收敛为有限的 `@sutu/ui-kit` 与简单参数 `<SchemaPanel>`，主界面与所有插件共用，禁止业务层和插件随意新增自定义 CSS 样式。

---

## 一、真实 Electron 三进程架构与所有权边界

> **关键修正**：开启 `sandbox + contextIsolation` 的 Renderer **无法直接加载 `.node` 原生模块**，也不能把 `napi-rs` 当作跨进程的“零 IPC 魔法”。必须清晰拆分 **Main / UtilityProcess / Renderer** 三层职责与跨进程通道。

```mermaid
flowchart TD
    subgraph Main["Electron Main 进程 (窗口 / 原生输入 / 权限与生命周期仲裁)"]
        WinMgr["窗口与多画布退出仲裁 (WindowId / 代次 / 焦点)"]
        InputRs["Rust napi-rs 输入模块 (Win: WinTab线程+HWND / Mac: AppKit主线程NSEvent)"]
        AuthBridge["Local Control Bridge (Named Pipe ACL / Unix Socket 私有目录 + Token)"]
    end

    subgraph Util["Electron UtilityProcess (Node + Rust napi-rs 重IO与后台插件)"]
        CoreRs["Rust napi-rs 核心 (ABR/PAT/PSD/ORA / SQLite WAL / PNG 编解码)"]
        PluginWorkers["受信任插件 Worker (网络生图 / ArtBoard Daemon WS 客户端)"]
    end

    subgraph Renderer["Electron Sandbox Renderer (实时画布 + 薄 React UI)"]
        Router["UnifiedSessionRouterV3 + IngressGateStateV3"]
        Engine["Canvas Engine (纯 TS + WebGPU + 模块化 WGSL + COW瓦片历史 + 只读叠层)"]
        Dispatcher["Document ActionDispatcher (单写者互斥状态机 + 两阶段原子事务)"]
        UI["薄 React 核心面板 + @sutu/ui-kit"]
        PluginHost["Plugin Host (受信任插件挂载 + Import Map 单例 + Generation 卸载)"]
    end

    Agent["外部 AI Agent (sutu-mcp / sutu CLI)"] --> AuthBridge
    InputRs -->|"有界环形缓冲 + TypedArray微批次 (专用MessagePort)"| Router
    Router --> Engine
    AuthBridge -->|"鉴权后的受控 RPC"| Dispatcher
    UI --> Dispatcher
    PluginHost --> Dispatcher
    PluginHost <-->|"强类型 RPC"| PluginWorkers
    Dispatcher --> Engine
    Engine <-->|"显式缓冲/单次拷贝 (控制内存峰值)"| CoreRs
```

### 1. 原生数位板低延迟链路（绝不退化于现有 Tauri 基线）
- **窗口与线程所有权按 OS 分治**：
  - **Windows**：Main 进程提供真实 `HWND`，由 Rust 专用线程轮询 WinTab；
  - **macOS**：`BrowserWindow.getNativeWindowHandle()` 返回的是 `NSView*` 而非 `NSWindow*`，必须在 **Main 的 AppKit 主线程**反查所属 `NSWindow*` 并安装/卸载 `NSEvent` 本地监听，回调只写入内存缓冲，绝不把原生窗口指针跨线程传给 `UtilityProcess`。
  - 每个绘画窗口绑定 `windowId`、生命周期代次、内容区坐标变换与焦点状态，防止副屏插件浮窗抢焦引发误笔。
- **高频输入传输协议（含端到端背压与过载收笔）**：
  - 采用 **Rust 有界环形缓冲 + 边沿触发唤醒 + 固定布局 TypedArray 微批次 + 专用 `MessagePort`** 推送至 Renderer，并设置**有限在途批次数与 ACK 水位**防止积压转移到 IPC 队列；macOS AppKit 主线程回调严禁阻塞等待。
  - 完整保留现有 `UnifiedSessionRouterV3 + IngressGateStateV3` 语义字段（`source`、`strokeId`、`pointerId`、`seq`、`phase`、压感/倾斜、时基与映射代次），在现有 `hover/down/move/up` 基础上补齐 **`cancel`（或显式会话中止消息）**；常规过载仅受控合并 `move` 并记录丢点，极端溢出或窗口销毁时显式中止会话并重置代次；`native_pump` 仅留作调试兜底。
  - **不虚标“零复制”**：受 Electron `MessagePortMain` transfer 规则与 V8 Memory Cage 限制，大块瓦片与输入批次优先用运行时分配缓冲或显式单次拷贝；仅当首版实测 P50/P95/P99 延迟劣于 Tauri 基线时，才评估原生共享内存环优化。

### 2. 多画布工作区所有权与可靠退出协议
补齐现有 Sutu 已经存在的内部多画布能力（`src/stores/artboard.ts`、`openCanvasCapture.ts` 与 `.sutu` 会话），明确三层所有权：
- **`Workspace → Board → CanvasDocument`**：清晰区分「当前活跃画布」「驻留画布会话」「未加载画布」，外部 ArtBoard 插件**只管外部评审参考板**，不替代 Sutu 内部多画布工作区。
- **可靠关闭协议**：退出时由 Main 拦截 `before-quit` / 窗口关闭，立即拒绝新写入，依次等待交互收尾 → 画布捕获 → SQLite WAL 持久化队列落盘确认后再销毁窗口（失败则保留窗口提示用户）；异常崩退依靠持续 WAL 检查点与恢复会话兜底，绝不只依赖退出事件。

### 3. 色彩管理与 Display Pass 3D LUT 管线（面向广色域与专业校色）
- **可选 `rgba16float` 工作精度 + 显存预算联动**：图层 Tile 与中间合成缓冲支持 `rgba8unorm` / `rgba16float` 双档（在支持 16-bit 浮点纹理的适配器上优先启用 `rgba16float`，避免低流量叠涂与拉曲线产生 8-bit 色带，同时将显存驻留预算与 8K 导出分块按双倍字节占用联动计算，启动时显式探测 WebGPU 适配器特性）。
- **Display Pass 统一 `3D LUT` 采样槽**：渲染管线末端预留可选的 `17³ / 33³ / 65³` 3D LUT 纹理槽（仅作用于视口显示，**存盘、`exportAsset` 导出与吸管取色一律排除**），以 120fps 零 CPU 转换同时承载 CMYK/sRGB 软打样、自定义胶片/校色预览与黑白明度检查。
- **文档 `colorProfile` + `UtilityProcess` 侧 `lcms2` 色彩桥**：文档元数据保存 `colorProfile`（工作空间与可选嵌入 ICC Profile 字节）；`crates/sutu-core-formats`（经 `napi-rs` 运行在 `UtilityProcess`）集成 `lcms2`（LittleCMS），负责 PSD/PNG 导入导出的 ICC 保留/转换，并按目标 `.icc` / `.cube` 烘焙紧凑 3D LUT 浮点表下发给 Renderer；WebGPU Canvas 上下文配置对应 `colorSpace`（`srgb` / `display-p3`）由同版 Chromium 遵循系统显示器 ICC。
- **工作空间吸管红线**：画布内吸管严格采样 WebGPU 工作空间像素并换算回文档色彩空间，**严禁调用 OS 屏幕截图取色**，杜绝显示器 ICC 二次污染导致色漂。

---

## 二、四类操作分层、文档互斥状态机与真原子事务

不再把快捷键、笔刷实时绘制、文档修改和外部异步生图硬塞进同一个 `ActionRegistry`，按生命周期严格拆分为 4 层：

| 层级 | 职责 | 典型例子 | 撤销与并发规则 |
| :--- | :--- | :--- | :--- |
| **1. `UI Command`** | 快捷键上下文、面板开关、菜单、IME 避让 | 开关笔刷库、切工具、打开羽化弹窗 | 不直接写文档；按输入法/焦点/模式条件路由 |
| **2. `Interaction Session`** | 120Hz 逐帧交互状态机 | 手绘笔触、套索、自由变换、曲线实时拖拽 | 持有文档写锁；结束提交时归并为单条历史 |
| **3. `Document Action`** | 可序列化、强类型、可回滚的文档写入 | 建/删/合图层、贴图入层、修改选区、应用滤镜 | 经 `ActionDispatcher` 执行两阶段原子事务；可选择性暴露给 MCP |
| **4. `External Job`** | 长耗时异步 IO 与外部副作用 | AI 生图、导出 PNG、ArtBoard 推送、ABR 导入 | **严禁放入可回滚事务**；完成后通过携带 `snapshotId` 的 `Document Action` 提交结果 |

### 1. 单写者互斥状态机与显式目标校验（严禁后台读取打断正在画的一笔）
- 每个 `CanvasDocument` 维护唯一写状态：`Idle | Stroke | Transform | Committing | Closing`，并统一以 `DocumentTarget`（`workspaceId`、`docId`、`documentEpoch`）标识目标文档（全栈统一用 `docId`，不混用 `canvasId`）。
- **版本规则**：`DocumentTarget` 只标识工作区、文档及代次。`WriteTarget` 附必填 `expectedRevision`，`ExportTarget` 还要绑定 `expectedSelectionRevision`。交互命令仅在起点取一次目标，外部调用者显式指定目标。异步回贴由宿主按不可变快照还原目标，在提交点核对活动文档、文档代次、文档与选区版本、插件代次和写状态。冲突不改像素或历史。
- **读取规则**：`inspect` 显式绑定 `DocumentTarget`，`snapshot` / `exportAsset` 绑定 `ExportTarget`，默认读取**最近已提交版本（Committed Snapshot）**，**绝不允许任何后台/Agent 读取隐式结束用户正在画的笔触或强制确认未完成的自由变换**。
- **写入规则**：所有写入入口在同一串行仲裁点重新核验 `DocumentTarget` 与写状态——**仅 `Idle` 允许开启新写入**；处于 `Stroke / Transform` 返回 `BUSY`（或按配置进入有超时等待队列），处于 `Committing / Closing` 直接拒绝。

### 2. 两阶段原子事务与 `DeviceLostRecovery` 分治
必须严格区分**普通执行失败（Abort）**与**GPU 设备丢失（`device.lost`）**：
1. **普通两阶段事务（应对校验失败、显存预算不足、单步执行异常）**：
   - **Prepare**：校验整批动作计划与显存预算 → 离屏准备 COW 临时瓦片、图层树与选区快照；
   - **Commit / Abort**：全部成功后一次性发布新版本与单条复合 Undo；任一步失败则销毁临时资源，原文档与 Undo/Redo 栈不受影响。
2. **GPU 设备丢失恢复协议（`DeviceLostRecovery`）**：
   - `device.lost` 会导致同一 GPU 设备上的旧纹理、COW 瓦片与 GPU-only Undo 全部失效，无法承诺“原样无损”。
   - 触发后立即冻结所有写入、作废旧设备代次、重建 `GPUDevice`，从独立于 GPU 的**持久化 SQLite WAL 检查点 + 已提交操作恢复日志**重建文档，并明确丢弃不可恢复的 GPU 临时历史、向用户提示恢复状态。

---

## 三、AI-Native 控制面（对标 Sculta）与 Headless 宿主

通过 `sutu-mcp` 和 `sutu` CLI 暴露 4 组原语及 1 种离线宿主，所有请求经 Main 进程 `Local Control Bridge` 鉴权（Windows Named Pipe 绑定当前登录用户 ACL，macOS Unix Socket 放用户私有目录，请求携带身份、权限范围 `read | write | export | network`、`requestId` 与超时）：

1. **`spec`（自描述能力手册）**：动态输出强类型 JSON Schema（由可判别联合 `EngineAction` 生成）、笔刷库清单、已授权暴露的插件命令及参数上下界。
2. **`inspect`（版本化完整场景树）**：返回 `schemaVersion`、`docKind`（`canvas | skysphere`）、尺寸/DPI/色域、图层父子树（含 `kind: raster | adjustment | group | background`、`locked`、混合模式、明确单位的 `opacity`、由增量元数据维护的 `contentBounds`——**禁止查询时扫全图**）、选区状态（`none | pending | ready`）与 `writeState`。
3. **`snapshot` + `commit_image`（带快照版本防错位的选区生图闭环）**：
   - **GPU 导出防卡顿**：仅合成导出 `exportRect`（选区 + `padding`）覆盖的瓦片集合，使用有限 Staging Buffer 池分批异步回读，**绝不分配整幅 8K RGBA**；用户处于 `Stroke` 态时暂停新的非紧急回读任务。
   - **不可变 `snapshotId` 与像素级对齐**：`snapshot` 返回短期受控 `assetId`（限制目录、大小与有效期）与不可变 `snapshotId`，绑定 `workspaceId`、`docId`、`documentEpoch`、`baseRevision`、`selectionRevision`、`selectionBounds`、`exportRect`、`imageSize`、`imageToDocument`、`mask.assetId`（原始 R8 蒙版）、`colorSpace` 与 `alphaMode`。
   - **防跨画布误写**：`commit_image` 必须显式引用 `snapshotId`，并指定尺寸失配策略（`fit | cover | reject`）与羽化语义（`reuse_mask | add_feather`）。若期间用户切换画布、改画布尺寸或变更选区，返回 `STALE_SNAPSHOT` 并保留生成图供用户手动重新定位，绝不静默错贴。
4. **`exec`（批处理与确定性笔触回放）**：
   - `draw_strokes` 必须携带完整 `BrushSnapshot`、笔刷/纹理资源哈希、随机种子、时间间隔、倾斜/旋转与收笔规则（完整覆盖 Dual Brush 与 Wet Edge），复用并解耦现有合成笔触回放链路。
   - **Skysphere 全景模式边界**：抽出纯投影数学模块，明确区分 `documentPixels`、`viewportPixels` 与球面坐标；在球面投影回贴契约完备前，显式拒绝 Skysphere 文档上的普通 2D 矩形 AI 回贴与外部矩形叠层，避免静默错位。
5. **可执行 Headless WebGPU 宿主**：
   - 普通 Node 进程没有 WebGPU：Live 模式下 `sutu` CLI 转发给已打开文档的 Renderer；离线 Headless 模式启动**同版 Electron 隐藏窗口**（关闭 `backgroundThrottling`、使用显式渲染完成信号，不依赖可见窗口 `requestAnimationFrame`），并在启动时探测 GPU 适配器能力与限制；离线写入必须独占获取现有 `.sutu` 写会话，禁止与 Live 实例同写同一工作区。

---

## 四、轻量插件体系：厚核心 + 受信任轻插件

### 1. 信任边界与核心/插件划分（说清真安全边界）
- **首版定位：受信任插件模型（Trusted-First）**。同 Renderer 主世界中的插件共享 DOM/事件循环，`UtilityProcess` 具备 Node 能力，因此 `permissions` 在首版属于**声明式能力边界与防误用校验**，仅用于运行官方内置与用户主动信任的本地插件；未来若开放陌生第三方插件，必须迁入独立沙箱页面 + 受控 RPC，数据型面板统一交由宿主渲染。
- **首版暂不开放插件注入自定义 WGSL**，避免插件错误 Shader 触发共享 WebGPU `device.lost` 拖垮主画布。

| 归属 | 包含模块 | 理由 |
| :--- | :--- | :--- |
| **锁死在 Core** | WebGPU 瓦片管线、笔刷/双笔刷/湿边引擎、WinTab/NSEvent 链路、图层/选区树、Skysphere 投影、Undo 事务、`.sutu` 多画布持久化 | 120Hz 热路径与强一致性内核 |
| **轻插件（独立迭代）** | **ArtBoard 联动**、**AI 生图面板**、**快捷导出预设**、独立参考浮窗、构图/透视辅助线、批量整理图层、外部资产库 | 高频演进、与渲染核心边界清晰 |

### 2. React 单例共享、多窗口弹出与无泄漏热重载
- **Import Map 保证 React 与 `@sutu/ui-kit` 严格单例**：宿主通过固定版本模块入口与 Import Map 提供 `react`、`react/jsx-runtime` 和 `@sutu/ui-kit`（开发/生产规则一致），杜绝双 React 实例破坏 Hooks 或 Theme Context。
- **面板挂载与弹出副屏**：受信任插件直接返回 React Component，由宿主挂载进主组件树并包裹 `ErrorBoundary`；当面板弹开为独立 `BrowserWindow` 时，跨窗口**只同步可序列化状态与事件**，每个弹出窗口拥有自己的 React 根、Theme Provider 与样式资源。
- **防旧异步任务回写的热重载协议**：每次插件激活分配递增 `generation` 与专属 `AbortSignal`；卸载/热重载时**先撤销旧代写权限、触发 `AbortSignal` 中止在途网络/WS/定时器、清理叠层与 React 根**，再激活新代模块。开发期优先采用 Vite HMR，后台 `Worker` 整体重建。

### 3. 统一 Monorepo 目录骨架
```text
sutu/
├── Cargo.toml                    # 唯一根级 Cargo Workspace（先解除 abr-wasm 相对路径耦合后合并）
├── pnpm-workspace.yaml           # 唯一前端 Workspace
├── crates/
│   ├── sutu-core-formats/        # 复用既有共享格式核心（ABR/PAT/PSD/ORA + lcms2 ICC 与 3D LUT 烘焙）
│   ├── sutu-input/               # WinTab / macOS NSEvent 采集、时基归一与有界缓冲
│   ├── sutu-storage/             # SQLite WAL 多画布持久化、检查点与会话锁
│   └── sutu-native-node/         # napi-rs 导出给 Main（输入）与 UtilityProcess（格式/存储）
├── packages/
│   ├── contracts/                # 唯一真相源：版本化 EngineAction / Inspection / MCP / SDK Schema
│   ├── engine/                   # 纯 TS + WebGPU 引擎、Skysphere 投影、事务与合成回放（0 React）
│   ├── ui-kit/                   # 封闭式 UI 原语库 + tokens.css + SchemaPanel（主界面与插件共用）
│   ├── plugin-sdk/               # 由 contracts 生成的精简 SDK 与宿主契约测试替身
│   ├── mcp-cli/                  # sutu-mcp 与 sutu CLI（Live 转发 + 隐藏 Electron Headless 宿主）
│   └── ui-core/                  # 极薄核心界面（只拼装 ui-kit）
├── plugins/                      # 官方一等公民插件（与用户本地插件共用同一套 SDK）
│   ├── artboard/                 # AGY ↔ ArtBoard 联动（独立演进，见独立方案）
│   ├── ai-generator/             # 多模型 AI 生图面板
│   └── quick-export/             # 快捷导出预设
└── apps/
    └── desktop/                  # Electron 壳（Main / UtilityProcess / Sandbox Renderer）
```

---

## 五、封闭式 UI 原语体系（`@sutu/ui-kit`）与防样式漂移

将绘画软件高频 UI 元素收敛为有限原语库，由宿主共享给 `ui-core` 与全部 `plugins/*`：
1. **四组有限原语**：
   - 布局与弹层：`PanelShell`、`PanelSection`、`ModalDialog`、`ContextMenu / Popover`、`ToolbarGroup`；
   - 参数与控制：`ScrubSlider`（拖拽/双击输入/滚轮微调）、`NumberInput`、`ToggleSwitch`、`SegmentedControl`、`SelectDropdown`、`IconButton / Button`；
   - 绘画专属原子：`ColorSwatch / HsvWheel`、`CurveCanvas`、`GradientBar`、`ThumbnailCard`、`TreeListRow`（均统一复用 `docs/standards/pointer-drag-session-model.md`）；
   - 简单参数表单：`<SchemaPanel />`（**仅覆盖简单参数面板**，内置默认值、校验、联动、忙碌/取消态与错误提示；复杂多态面板如完整多服务商 AI 面板，直接用受审查的 `@sutu/ui-kit` 原语组合，不强行塞进 SchemaPanel）。
2. **防样式漂移 3 条门禁**：
   - UI 主题色/间距/圆角/字号统一来自 `tokens.css` 语义变量（将「UI 主题色门禁」与「画布动态取色/色轮色值」明确区分，不误伤绘画颜色值）；
   - Lint 禁止业务面板与插件新建自定义 `.css` 文件或使用原生 `<input type="range">`；
   - 新增原语必须单独进 `packages/ui-kit` 评审并补独立沙盒预览。

---

## 六、从 Sutu `0.24.3` 迁移的先决验证与收口清单

**先固定行为，再改变结构**。Phase 0 先在当前 Tauri 上采集对照数据，验证回放入口、格式一致性与双端原生输入。原型阶段仅替换输入传输和窗口适配。双端通过后再决定扩大迁移。调色、精度升级、插件化、外部服务均单独交付，禁止和保行为迁移共用一次验收。
1. **解耦运行时检测**：重构现有 [runtime.ts](../../../src/platform/runtime.ts#L1-L39)（当前仅识别 `web | tauri` 会把 Electron 误判为普通 Web），抽象 `DesktopRuntime` 能力接口并新增 Electron 适配器；启动时强校验实际数位板后端与请求一致。同步迁移默认后端选择、窗口移动隔离与会话心跳等能力判断，保留 Web 路径，禁止 Electron 静默落到 PointerEvent。
2. **双端最小原型门禁（PoC，固定端到端测量口径）**：在真实 Windows 与 macOS 硬件上锁定同一数位板、刷新率、双笔刷/湿边预设、8K 画布、标准测试轨迹及后台导出/自动保存混合负载，统一原生与 Renderer 时钟；分开统计首笔、连续笔迹与收笔从**驱动采集到实际显示呈现（Present）**的 P50/P95/P99（GPU 提交/完成时间作为分段诊断），验证全面不劣于现有 Tauri 基线、漏笔/粘笔/混源归零，并建立分平台像素误差基线。
3. **解除源码耦合再合 Cargo Workspace**：先剥离 [crates/sutu-abr-wasm/src/lib.rs](../../../crates/sutu-abr-wasm/src/lib.rs#L3-L10) 对 `src-tauri` 的相对路径引用，把 ABR 逻辑合入共享格式 crate 后再统一根级 `Cargo.toml`（配合 `line-tables-only`、`lld-link`、精简 `tokio` features，体积以实测为准）。
4. **逐项下线 `window.__canvas*`**：从 [调用清单](../../../scripts/v2/legacy-uses.json) 选择一项，先用同一测试驱动记录旧版结果，再把 [命令](../../../src/commands/registry.ts#L29) 和回放脚本的调用归入四层。运行新旧对比，核对像素与撤销副作用，迁完调用方后删除该全局入口并降低清单上限。保留测试驱动，禁止新增生产旁路。
