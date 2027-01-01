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

复用旧候选根 workspace 的单目标目录、共享 lock、开发期精简调试信息、依赖不产调试符号、发布 strip/LTO 思路。新的根 workspace 只包含 Rust 原生模块及共享库，默认构建不包含 Tauri、Electron、WASM 或 Slint 试验。旧宿主和隔离试验 retain 各自入口，不迁移其锁或生成产物。原生生产代码只使用根 `Cargo.lock` 与 `target/`，不为每个子 crate 建立 target。Release 保留 `opt-level=3` 作为性能基线，需测量体积与笔刷吞吐后再决定更小的优化级别。默认编译只选择用到的依赖、图像特性与 Windows API；没有需要时不引入框架。开发模式 line tables、依赖 debug=0、测试 debug=0，发布 LTO、strip。缓存与产物不入 Git；不自动删除用户已有旧构建缓存。依赖或发布体积变化有实测报告再调整预算。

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
