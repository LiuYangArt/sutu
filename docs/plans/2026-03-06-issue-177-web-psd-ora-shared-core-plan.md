# Issue #177 详细计划：Web 端 PSD/ORA 导入导出（共享 Rust Core，不改桌面行为）

**日期**：2026-03-06  
**状态**：Draft（待实现）  
**关联 Issue**：#177 / https://github.com/LiuYangArt/sutu/issues/177  
**上游依据**：
- `docs/plans/2026-03-05-web-cloudflare-pages-mvp-plan.md`（阶段 D）
- `docs/plans/2026-03-05-issue-174-web-runtime-adapter-plan.md`
- `docs/plans/2026-02-15-ipad-native-a-route-plan.md`
- `docs/testing/cross-platform-core-consistency-v1.md`

**计划置信度**：0.89（高）  
**一句话结论**：Web 端 PSD/ORA 必须走“**共享 Rust 格式 Core + WASM 包装 + Web Worker 集成**”路线；不再为 Web 维护独立的 TS 格式实现，桌面端对外行为保持不变，未来格式逻辑调整也只改共享 Core 一处。

---

## 1. 直接结论

针对当前 issue，推荐采用以下方案：

1. 把现有 `src-tauri/src/file/psd/*`、`src-tauri/src/file/ora.rs` 与 `src-tauri/src/core/formats/*` 进一步收敛为**平台无关的共享格式 Core**。
2. 共享格式 Core 必须新增 **bytes-first API**，让 Web 可以直接喂 `File/Blob/ArrayBuffer`，而不是依赖桌面路径语义。
3. 桌面端继续保留现有 `save_project_v2/load_project_v2` 与文件工作流，对外行为、参数、用户体验不变。
4. Web 端通过单独的 **WASM 包装层** 调用同一份 Rust Core，并在 **Worker** 中执行导入导出，避免阻塞主线程。
5. 以后桌面端若修改 PSD/ORA 行为，必须先改共享 Core，再由桌面与 Web 同步复用；禁止在 Web 层额外做格式语义补丁。

这条路线的核心价值不是“让 Web 也能打开 PSD/ORA”，而是把 **PSD/ORA 的语义源** 从“桌面实现”升级为“共享 Core 实现”，从而解决后续长期同步问题。

---

## 2. 目标与硬约束

### 2.1 目标

1. Web 端支持 `.psd` / `.ora` 的导入与导出。
2. 桌面端现有 PSD/ORA 行为不回退、不改用户入口、不改现有命令签名。
3. Web 与桌面对同一文件的导入导出结果遵循同一套 `ProjectDataCore` 语义。
4. 未来桌面端 PSD/ORA 支持矩阵发生调整时，Web 不需要再单独重做一遍。

### 2.2 硬约束

1. **禁止**为 Web 新写一套独立的 TS PSD/ORA parser/writer 作为长期实现。
2. **禁止**修改桌面端已上线的文件打开/保存主流程对用户的表现方式。
3. **禁止**让 Web 为了兼容格式而绕开 `ProjectDataCore`，直接发明另一套数据模型。
4. 所有用户可见文案仍需走 i18n；Web 不支持的能力必须显式提示，不得静默失败。

### 2.3 范围内

1. PSD/ORA 共享格式 Core 的抽离或正式固化。
2. bytes-first import/export API 设计与落地计划。
3. Web WASM 封装、Worker 集成、前端运行时接线方案。
4. 桌面/Web 一致性门禁、支持矩阵、回归样例计划。

### 2.4 范围外

1. 不新增与 PSD/ORA 无关的 Web 文件能力扩展。
2. 不改变桌面端 WinTab/MacNative、GPU 绘画、项目管理等行为。
3. 不承诺超出当前 `ProjectDataCore` 可表达范围的 Photoshop/OpenRaster 全规格支持。

---

## 3. 当前事实与根因

### 3.1 已有的好基础

当前仓库已经具备 4 个关键前提：

1. 桌面端 `save_project_v2/load_project_v2` 已经走 `crate::core::formats::save_project_core/load_project_core`。
2. `save_ora_core` 与 `save_psd_core` 已经直接消费 `ProjectDataCore`，说明格式写出主语义已经开始走共享 contract。
3. `docs/plans/2026-02-15-ipad-native-a-route-plan.md` 已明确 PSD/ORA 属于共享 Rust Core 范畴。
4. 仓库已有 `crates/sutu-abr-wasm` 先例，证明“Rust 能力编译为 Web WASM 并被前端复用”符合当前项目方向。

### 3.2 当前真正的缺口

问题不是“Web 还没写 PSD/ORA 按钮”，而是以下三个结构缺口：

1. `core::formats` 目前仍偏 **path-based**，Web 直接复用时缺少 bytes-first 入口。
2. 当前 PSD/ORA 实现仍主要嵌在 `src-tauri` 内部，**物理边界还不够强**，未来格式逻辑演进仍有被桌面壳层绑死的风险。
3. 目前还没有“**桌面 native 与 Web WASM 结果必须一致**”的自动化门禁，因此即便 Web 接上了，也可能再次漂移。

### 3.3 根因判断

本 issue 的根因不是“Web 少一个解析器”，而是“**格式能力尚未被制度化为真正的多端共享 Core**”。

如果只在 Web 侧补一层临时实现，今天能导入，明天桌面端 PSD/ORA 改了，Web 还是得重新跟；这正是本次必须避免的事情。

---

## 4. 方案对比

### 方案 A：共享 Rust Core + WASM（推荐）

**效果/用途**：桌面与 Web 使用同一份格式逻辑；Web 只是换一个调用载体。  
**优点**：

1. 语义源唯一，未来同步成本最低。
2. 能直接继承桌面端已存在的 PSD/ORA 逻辑与测试资产。
3. 最符合“共享 Core + 多端适配层”的长期架构。

**缺点**：

1. 需要补齐 bytes-first API 与 wasm 包装，初期工程量高于纯前端方案。
2. 需要处理依赖在 wasm 目标下的兼容性与体积问题。

### 方案 B：Web 单独实现 TS PSD/ORA

**效果/用途**：Web 可快速做出一版能跑的导入导出。  
**优点**：

1. 早期接线快，前端同学可独立推进。

**缺点**：

1. 与用户需求正面冲突，未来桌面行为变化后 Web 仍要重复维护。
2. 支持矩阵、混合模式、偏移、图层语义极易与桌面漂移。
3. 长期成本最高。

### 方案 C：服务端/远端转换

**效果/用途**：Web 上传文件到服务端，让服务端代做 PSD/ORA 导入导出。  
**优点**：

1. 前端实现压力较小。

**缺点**：

1. 与当前 Cloudflare Pages/纯前端路径不匹配。
2. 增加网络、隐私、离线、成本与可维护性问题。
3. 本质上仍没有解决本地多端共享 Core 的需求。

### 结论

推荐方案 A。  
不是因为它“最先进”，而是因为它是**唯一能同时满足**“不改桌面行为”和“未来桌面改了 Web 不用重做”这两个条件的方案。

---

## 5. 推荐目标架构

## 5.1 架构原则

1. **格式语义唯一来源**：共享 Rust Core。
2. **桌面适配层只负责路径、命令、文件系统桥接**，不再承载格式规则本身。
3. **Web 适配层只负责文件选择/保存与 Worker/WASM 调用**，不再承载格式规则本身。
4. **所有格式变更先改共享 Core，再编译到桌面/Web**。

## 5.2 目标分层

建议收敛为以下 4 层：

1. **Shared Format Core（Rust）**
   - 定义 PSD/ORA 的 load/save 逻辑
   - 面向 `ProjectDataCore`
   - 同时提供 path-based 与 bytes-first API
2. **Desktop Adapter（Rust / Tauri）**
   - 保留 `save_project_v2/load_project_v2`
   - 把路径读写与命令暴露给桌面前端
3. **Web WASM Wrapper（Rust + wasm-bindgen）**
   - 把 bytes-first API 暴露给浏览器
   - 只做序列化/反序列化与错误映射，不做额外格式语义
4. **Web Runtime Integration（TS）**
   - 文件选择、保存、Worker 调度、错误提示、store 接线

## 5.3 推荐目录演进

### 最终建议目录

1. `crates/sutu-core-formats`
   - 平台无关 PSD/ORA 读写核心
2. `crates/sutu-formats-wasm`
   - Web 封装层（依赖 `sutu-core-formats`）
3. `src-tauri/src/core/formats/*`
   - 逐步变为对共享 crate 的轻包装，或直接迁出后保留兼容门面
4. `src/platform/formats/*`
   - Web/Tauri 运行时文件格式接入层

### 过渡策略

如果第一步直接拆 crate 风险过大，可先做“逻辑内聚 + API 冻结”，再在同一波次中物理迁出。  
但注意：**这个过渡只能是短期迁移手段，不应长期停在 `src-tauri` 内部路径复用**。  
原因很简单，只有物理共享 crate 才能真正把“桌面改了，Web 自动继承”落到工程结构上。

---

## 6. 核心接口设计

## 6.1 共享格式 Core 的 API 目标

建议把格式 API 明确成以下两类：

### A. bytes-first 主接口

1. `load_project_core_from_bytes(format_hint, bytes) -> ProjectDataCore`
2. `save_project_core_to_bytes(format, project) -> Vec<u8>`
3. `detect_project_format(bytes, file_name_hint) -> ProjectFormat`

这是 Web 与未来 iPad 的主接口，也是桌面端未来应优先复用的接口。

### B. path-based 兼容接口

1. `load_project_core_from_path(path) -> ProjectDataCore`
2. `save_project_core_to_path(path, format, project) -> ()`

这类接口只做文件读写桥接，不承载额外格式逻辑。  
桌面端继续通过它们保持现有用户体验不变。

## 6.2 数据模型约束

格式 Core 与 Web/WASM 之间只交换：

1. `ProjectDataCore`
2. `LayerDataCore`
3. 结构化错误类型

禁止 Web 端在导入后再自行补字段、修图层顺序、重写混合模式映射。  
否则 Web 很快就会从“复用 Core”再次退化成“半共享、半自定义”。

## 6.3 错误模型

建议新增统一的格式错误语义：

1. `unsupported_feature`
2. `invalid_file`
3. `decode_failed`
4. `encode_failed`
5. `runtime_unavailable`

桌面与 Web 可以把错误展示方式做不同适配，但错误分类和语义必须来自同一份共享层定义。

---

## 7. 桌面端零回归约束

为满足“不能影响或者改变当前桌面端行为”，本计划要求以下不变量：

1. `save_project_v2/load_project_v2` 的命令名、参数、返回结构保持不变。
2. 桌面端的文件对话框、最近文件、自动保存、路径语义全部保持现状。
3. 任何共享 Core 抽离都必须先保证桌面 roundtrip 与现有行为一致，再允许 Web 接入。
4. 若某个格式能力在桌面端尚未真实支持，Web 不得自行超前定义另一套行为。

### 7.1 桌面端改造边界

允许改的只有：

1. 内部调用路径
2. 模块拆分位置
3. path 与 bytes 的桥接层
4. 测试与门禁

不允许改的包括：

1. 用户操作入口
2. 桌面 UI 行为
3. 现有文件保存/打开主路径的对外语义

---

## 8. Web 端导入导出链路设计

## 8.1 导入链路

推荐导入流程：

1. Web adapter 打开 `FilePicker` 或接收拖拽文件
2. 前端读取 `ArrayBuffer`
3. 把二进制数据发送给 `formats worker`
4. Worker 调用 `sutu-formats-wasm.load_project_core_from_bytes`
5. 返回 `ProjectDataCore`
6. 由前端现有文档装载逻辑把 `ProjectDataCore` 注入 document store
7. UI 根据格式能力与不支持特性提示结果

### 设计重点

1. 解析必须在 Worker 里做，避免 PSD/ORA 大文件卡住主线程。
2. Web 不应再通过 Tauri `invoke` 走桌面命令。
3. 导入后的文档结果必须与桌面 `load_project_v2` 使用同一份结构。

## 8.2 导出链路

推荐导出流程：

1. 前端从当前文档生成 `ProjectDataCore`
2. 主线程把 `ProjectDataCore` 发给 `formats worker`
3. Worker 调用 `sutu-formats-wasm.save_project_core_to_bytes`
4. 返回目标格式字节流
5. Web adapter 使用 File System Access API 保存；不支持时用 Blob 下载

### 设计重点

1. Web 文件保存能力属于运行时边界问题，应接到 #174/#175 的 adapter，不单独发明存储路径系统。
2. `save_project_core_to_bytes` 返回的内容必须直接来自共享格式 Core，而不是在 TS 里二次打包 ZIP/PSD。
3. 导出后的文件名与扩展名规则可按 Web adapter 管理，但文件内容语义不属于 adapter 职责。

## 8.3 性能策略

1. WASM 包体懒加载，用户首次触发 PSD/ORA 时再初始化。
2. 解析/编码统一放 Worker。
3. 对超大文件提供“处理中”状态与中断友好的 UI。
4. 长期可追加“探测元数据先于完整解码”的能力，但这不是第一阶段阻塞项。

---

## 9. 支持矩阵策略

本 issue 必须产出**真实支持矩阵**，而不是写成“理论上 PSD/ORA 都支持”。

### 9.1 支持矩阵的判定原则

1. **桌面端真实行为优先**，不是文件格式规范全文优先。
2. **`ProjectDataCore` 可表达字段优先**，超出 contract 的能力默认不承诺。
3. **Web 支持矩阵默认继承桌面**，不单独立一套口径。

### 9.2 当前应承诺的最小共享能力

基于当前 `ProjectDataCore` 与已有 writer/loader，可把第一版共享矩阵收口为：

| 能力 | PSD Import | PSD Export | ORA Import | ORA Export | 语义源 |
|---|---|---|---|---|---|
| 文档宽高/DPI | 是 | 是 | 是 | 是 | `ProjectDataCore` |
| 图层顺序 | 是 | 是 | 是 | 是 | `layers[]` |
| 栅格像素内容 | 是 | 是 | 是 | 是 | `layer_png_bytes` |
| 图层可见性 | 是 | 是 | 是 | 是 | `visible` |
| 图层锁定状态 | 按桌面现状 | 按桌面现状 | 按桌面现状 | 按桌面现状 | `locked` |
| 图层透明度 | 是 | 是 | 是 | 是 | `opacity` |
| 混合模式映射 | 按桌面现有映射 | 按桌面现有映射 | 按桌面现有映射 | 按桌面现有映射 | `blend_mode` |
| 图层偏移 | 是 | 是 | 是 | 是 | `offset_x/y` |
| 背景层标记 | 按桌面现状 | 按桌面现状 | 按桌面现状 | 按桌面现状 | `is_background` |
| 缩略图/合成图 | 是 | 是 | 是 | 是 | `flattened/thumbnail` |

### 9.3 第一阶段明确不承诺

除非桌面端已经明确支持并通过同一套共享测试，否则 Web 第一阶段不承诺：

1. 图层组层级
2. 调整图层
3. 文本层
4. 图层样式
5. 蒙版
6. 智能对象
7. 额外私有元数据编辑能力

这一点不是保守，而是为了防止 Web 先立一套“看似完整”的规格，后面又与桌面分叉。

---

## 10. 分阶段实施计划

## 阶段 0：能力冻结与样例集建立（0.5~1 天）

**目标**：先冻结“共享什么、不共享什么、怎么判定一致”。  
**关键任务**：

1. 明确第一版 PSD/ORA 支持矩阵。
2. 为 PSD/ORA 建立固定样例集与 roundtrip 基线。
3. 增加“桌面 native vs bytes-first Core”的对照测试口径。

**产出物**：

1. 本计划文档
2. 测试样例清单
3. 支持矩阵草案

**完成定义**：

1. 评审时不再争论“Web 到底该支持多全”，而是按矩阵执行。

## 阶段 1：共享格式 Core 固化（1.5~2.5 天）

**目标**：把 PSD/ORA 从“桌面内部逻辑”提升为“多端共享能力”。  
**关键任务**：

1. 抽离或正式固化 `sutu-core-formats`。
2. 为 PSD/ORA 增加 bytes-first API。
3. 保留 path-based 包装，桌面端不改命令签名。
4. 新增 path-vs-bytes 一致性测试。

**完成定义**：

1. 桌面端仍能通过现有 `save_project_v2/load_project_v2` 工作。
2. 同一文件经 path 与 bytes 读取结果在 `ProjectDataCore` 层对齐。

## 阶段 2：WASM 包装与 Worker 骨架（1~1.5 天）

**目标**：让 Web 能调用共享 Core，而不是再走 Tauri。  
**关键任务**：

1. 新建 `crates/sutu-formats-wasm`。
2. 导出 `load_project_core_from_bytes` / `save_project_core_to_bytes`。
3. 新增前端 `formats worker` 与 TS 类型层。
4. 建立错误映射与懒加载初始化。

**完成定义**：

1. 浏览器环境可把 PSD/ORA 字节流解析成 `ProjectDataCore`。
2. 浏览器环境可把 `ProjectDataCore` 编码成 PSD/ORA 字节流。

## 阶段 3：Web 导入接线（1~1.5 天）

**目标**：完成 Web 端文件打开闭环。  
**关键任务**：

1. 接入 File Picker / 拖拽入口。
2. 通过 Worker + WASM 导入为 `ProjectDataCore`。
3. 注入现有文档装载流程。
4. 完成失败提示与 i18n 文案。

**完成定义**：

1. Web 可打开最小 PSD/ORA 样例。
2. 与桌面导入同一文件后，文档结构字段一致。

## 阶段 4：Web 导出接线（1~1.5 天）

**目标**：完成 Web 端保存/下载闭环。  
**关键任务**：

1. 从当前文档生成 `ProjectDataCore`。
2. 通过 Worker + WASM 输出目标格式字节流。
3. 走 Web adapter 保存到本地文件。
4. 补全导出成功/失败与覆盖确认体验。

**完成定义**：

1. Web 导出的 PSD/ORA 可被桌面端重新打开。
2. Web 导出的 PSD 至少可被一个外部工具重新打开。
3. Web 导出的 ORA 至少可被桌面端与一个兼容工具重新打开。

## 阶段 5：一致性门禁与文档收口（0.5~1 天）

**目标**：把“这次做成”变成“以后不再漂移”。  
**关键任务**：

1. 增加桌面 native / shared core / wasm 三方一致性测试。
2. 固化支持矩阵与 PR 检查项。
3. 明确未来格式变更必须修改共享 Core 的开发规约。

**完成定义**：

1. 后续 PSD/ORA 改动无法只改桌面而不改共享测试。

---

## 11. 测试与验证方案

## 11.1 Rust/Core 测试

必须补齐以下自动化：

1. `PSD path vs bytes` 一致性
2. `ORA path vs bytes` 一致性
3. `save to bytes -> load from bytes` roundtrip
4. `desktop command output -> shared core output` 一致性

## 11.2 WASM 对齐测试

建议新增以下验证：

1. 同一个 `ProjectDataCore` 经 native Rust 与 wasm 输出后，都能被共享 loader 正常打开。
2. 同一个 PSD/ORA 字节流经 native 与 wasm 解析后，关键字段一致：
   - 文档尺寸
   - 图层顺序
   - 图层偏移
   - 可见性
   - 透明度
   - 混合模式

## 11.3 Web 前端测试

1. Worker 调用契约测试
2. 文件导入导出入口测试
3. 错误提示与 i18n key 测试
4. 运行时边界测试：Web 不应调用 Tauri `invoke` 完成 PSD/ORA

## 11.4 手动验证

### Web

1. 打开一个最小 PSD
2. 打开一个最小 ORA
3. 编辑后分别导出 PSD/ORA
4. 刷新后重新导入

**预期**：

1. 无白屏/卡死
2. 图层顺序、偏移、透明度无明显异常
3. 导出的文件可重新打开

### Desktop

1. 按现有流程保存 PSD/ORA
2. 按现有流程打开 PSD/ORA
3. 自动保存与最近文件流程保持不变

**预期**：

1. 用户感知路径不变
2. 无行为回退

---

## 12. 未来同步机制

这一节是本计划最重要的部分，专门回答“以后桌面端改了，Web 为什么不用重做”。

### 12.1 单一变更入口

未来所有 PSD/ORA 语义变化，必须优先改：

1. `sutu-core-formats`
2. 与其配套的共享测试
3. 支持矩阵文档

而不是先改桌面端 wrapper 或 Web 层补丁。

### 12.2 双端只做适配，不做格式语义

1. 桌面层负责文件路径、命令、系统对话框。
2. Web 层负责文件字节、Worker、保存下载。
3. 两边都**不拥有** PSD/ORA 语义。

### 12.3 强制一致性门禁

凡是改到共享格式 Core 的 PR，必须同时跑：

1. native Rust roundtrip
2. wasm roundtrip
3. Web worker 契约测试
4. 支持矩阵相关样例回归

这样桌面端能力变化时，Web 不需要“重新设计”，只需要重新构建并通过同一套测试。

---

## 13. 风险与应对

1. **风险：现有 PSD/ORA 依赖在 wasm 目标下存在兼容问题**  
   应对：先做 wasm 编译 spike；若依赖不兼容，优先在共享 Core 内替换依赖或拆出平台相关 I/O，**不转向纯 TS 重写**。

2. **风险：格式包体积过大，影响 Web 首次加载**  
   应对：懒加载 + Worker + 首次使用时初始化；非 PSD/ORA 场景不预加载。

3. **风险：桌面抽离过程中引入回归**  
   应对：保持命令与前端入口不动，只替换内部实现，并在每一步都跑桌面回归。

4. **风险：支持矩阵说得太满，后续无法兑现**  
   应对：矩阵以 `ProjectDataCore` 与现有桌面真实行为为上限，不按完整 PSD/ORA 规范承诺。

---

## 14. 与相邻 Issue 的关系

1. **#174 Web 运行时适配层**  
   - 是 #177 的运行时底座。  
   - Web 文件打开/保存与错误提示建议复用 #174 的 adapter 边界。

2. **#175 Web 文件能力增强**  
   - 与 #177 在“Web 保存体验”上有直接关联。  
   - #177 的格式编码可先做，最终保存交互建议复用 #175 的能力层。

3. **#176 Web ABR 导入**  
   - 优先级仍高于 #177。  
   - 但其已有 `sutu-abr-wasm` 经验可直接为 #177 复用。

---

## 15. 完成定义（DoD）

满足以下条件，才可判定本 issue 完成：

1. Web 能导入和导出 `.psd` 与 `.ora`。
2. Web 与桌面使用同一份共享格式 Core，而不是两套独立实现。
3. 桌面端用户入口、命令签名、保存/打开主流程无行为回退。
4. 共享格式 Core 提供稳定的 bytes-first API。
5. 存在桌面 native / shared core / wasm 三方一致性测试。
6. 支持矩阵文档已明确哪些能力真实支持、哪些暂不承诺。
7. 未来桌面端 PSD/ORA 改动有明确工程规则：必须先改共享 Core，Web 自动继承，不再单独重做。

---

## 16. 推荐执行顺序

如果现在开始正式落地，建议按以下顺序推进：

1. 先完成 `阶段 1：共享格式 Core 固化`
2. 再完成 `阶段 2：WASM 包装与 Worker 骨架`
3. 然后优先打通 Web 导入
4. 最后补 Web 导出与支持矩阵收口

原因很直接：

1. 没有共享 Core，后面所有 Web 工作都建立在不稳定地基上。
2. 先导入后导出更容易验证结构正确性。
3. 先把“共享”和“同步”问题解决，再谈 Web UI 体验，成本最低。
