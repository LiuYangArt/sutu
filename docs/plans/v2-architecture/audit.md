# Sutu v2 架构审计与集中验收

审计基线为本地分支 `v2/architecture-refactor` 的第二十六轮，离屏实验基线 `2cacdf5c`，原生原型基线 `7e3ca9ac`，平台研究起点 `21b1f398`，R23 功能验收提交 `659dacb3a5428f809a776108226b7c73ef3f6692`，R22 事务与恢复提交 `892b35d24dcb16b0bd30203b97d0c98a79a2fe3b`，R21 功能验证提交 `addf4137e248de0c5dc4401a764a0e42dcce6a60`，完整回放基线 `c93f01ff`。本文与 [实施记录](implementation.md) 配套。主架构是候选目标，SDK 是草案。每行的「已实现」只覆盖该行描述的范围。证据缩写 Rn 指 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round<n>/`，旧轮次保留当时的构建和结果。命令均从仓库根目录运行。没有实际证据的条目不计通过。

**结论**　保留 Tauri。正式迁移还缺内容帧到实际显示的可审计关联、两平台实笔对照和实时分组下的一致性证据。软件层也仍有独立交付，不能把剩余工作归结为手感验收。

## 原始范围与取舍

- [Phase 0](phase-0.md) 先固定行为，原型仅替换窗口和输入。主架构第六节要求先过双端门禁，再扩大迁移。调色、精度、插件化与外部服务分别验收。
- [主架构](sutu-ai-native-architecture.md) 第一节要求内部 Workspace、Board、CanvasDocument 区分活跃、驻留和未加载，关闭时拒写、收尾、捕获并确认落盘。未要求多个并行活动渲染器、任意数量常驻标签或给每个草稿保留完整撤销栈。
- 第二节要求普通事务失败不改文档及历史，设备丢失时重建已提交文档并提示丢弃不可恢复的历史。跨重启无限撤销、任意 GPU 历史重放不是验收条件。持久化瓦片索引用于降低像素日志成本，不能替代完整的设备重建协议。
- [SDK](sutu-plugin-sdk-draft.md) 的示例可编译不等于宿主实现。当前 [示例入口](snapshot-example.ts) 重导出共享快照函数。[ArtBoard](artboard-sutu-integration-plan.md) 的外部服务和插件与 Sutu 内部工作区分别交付。

## Phase 0 和主架构第一、六节

| 要求 | 级别 | 代码、证据与差距 |
| --- | --- | --- |
| Web、Tauri、候选 Electron 能力、默认后端、窗口移动与心跳 | 部分 | `src/platform/runtime.ts`、`src/platform/desktopInput.ts`、`src/platform/adapter/`、`src/stores/tablet.ts`。R2 smoke-final.log、R15 v2-final.log。候选仅输入与窗口，未承接桌面存储和生产心跳 |
| 主线程窗口、WinTab 专线程、代次与焦点、取消、ACK 和过载 | 待真机门禁 | `apps/desktop/{main,preload,transport}.cjs`、`apps/desktop/native/src/{mac,win}.rs`、`crates/sutu-input/src/`、`src/engine/kritaParityInput/unifiedSessionRouterV3.ts`。R2 win-final2.log、`scripts/v2/transport.test.mjs`。Windows 仅交叉检查部分模块，完整 Tauri 构建缺 Windows SDK，单绘画窗口 |
| 固定负载与保存 | 已实现限定场景 | `src/stores/file.ts`、`scripts/v2/{workload,checkpoint-proof,compare-snapshots}.mjs`。R20 review1.json、review2.json。每轮两端均完成 20 项后台任务，Tauri 每轮 10 份冻结内容均匹配，9 份过期、末份当前。当前绑定和冻结快照分别计数 |
| 首笔逐像素一致性 | 部分 | R20 arithmetic-final.log。两轮常规回放一次有两个通道差 1，一次相同。同一 Electron 内改变移动事件分组即可重现。两端逐点提交诊断一致，实时调度未保证逐位相同 |
| 实笔到 Present | 待平台研发及真机门禁 | `scripts/v2/surface/`、`scripts/v2/{trace-host,platform-present,clock,evidence,join-present,pen-baseline}.mjs`。R20 webkit.json、cdp.json。公开接口未给出首次包含笔迹的内容提交到系统显示身份的链路。必须先有可审计的平台映射，单独持笔无法解决 |
| Win64 构建 | 部分 | R19 sutu-input.log、native.log、win-static.log 交叉检查通过。src-tauri.log 缺标准库头，dll.log 缺 link.exe，win-lld.log 缺 SDK 导入库。须在具备 MSVC、Windows SDK 和 WebView2 的 x64 环境跑完整构建及 Rust lint |
| 吸管工作色 | 已实现限定场景 | `src/components/Canvas/inputSession/eyedropperSession.ts`、`e2e/move-tool.spec.ts`。R19 pick-unit.log、pick2.log。正常抬起可完成首个在途读，取消、过期和新会话拒绝，灰度预览中瞬时点击与按住均取原色 |
| 画笔、橡皮、缩放、导出、变换与跨瓦片 | 部分 | `e2e/`、`playwright.gpu-stress.config.ts`、`scripts/v2/merge-bands-probe.mjs`。R6 e2e.log、R14 bands.log、R15 move.log。须独立核对真实 GPU 适配器与闪烁 |
| 格式核心、ABR/WASM、Cargo | 已实现 | `Cargo.toml`、`crates/sutu-core-formats`、`crates/sutu-abr-wasm`、`crates/sutu-formats-wasm`。R3 formats1.log、workspace-check.log、wasm-abi-final.log。六成员根工作区和原文件契约。未将链接器、包体优化或 ICC 算作通过 |
| 全局画布入口退役 | 部分 | `src/document/{actions,interactionActions,surfaceActions}.ts`、`src/commands/registry.ts`、`scripts/v2/legacy-uses.json`。源码 19 处限类型和 DEV，`node scripts/v2/check-production.mjs` 检查生产分块，R15 bundle.log。旧驱动仍使用开发绑定，未移除所有其他运行时探针。字符串检查不能排除动态拼接 |
| Main、UtilityProcess、Sandbox Renderer，统一 Chromium/Dawn | 待真机门禁 | `apps/desktop/` 为隔离原型。未切换默认宿主，未实现完整 UtilityProcess 文件、存储和插件后台所有权。须先通过双平台对照 |
| 内部多画布、退出、会话独占 | 部分 | `src/stores/artboard.ts`、`src/artboard/content/openCanvasCapture.ts`、`src/appExitPersistence.ts`、`src/stores/{desktopPersistenceQueue,desktopSwitch,switchDrafts}.ts`、`src-tauri/src/workspace/{sutu_sessions,sutu_tiles}.rs`。R10 wal.log、R15 switch-host.log。切换草稿是额外保护，不能取代 .sutu 会话。缺统一驻留资源清退和 Electron Main 关闭仲裁 |
| 工作精度和色彩 | 部分 | `packages/engine/pngColor.ts`、`src/document/patchApproval.ts`、`PatchDialog.tsx`。v1 置入为 sRGB 非预乘 RGBA8、R8 覆盖率。R18 patch-ui-retry.log 识别带 ICC 的生成样本并提示降级，未证实高精度工作空间及各平台 ICC 变换精度 |
| ICC、lcms2、显示专用 LUT | 部分 | `packages/engine/displayLut.ts`、`src/gpu/displayProof.ts`、`shaders/displayProof.wgsl`。R18 proof-final.log、viewport.log 验证 17³、33³、65³ 色卡、视口开关、导出隔离和按住取色。R21 的 `src/utils/displayP3.ts` 和 `src-tauri/src/icc_export.rs` 在桌面快速导出中将 sRGB RGBA8 转为 Display P3，嵌入矩阵和曲线。见 color5.log 与 export-profile.log。缺文档级 ICC 保留、lcms2 通用转换、物理屏幕校准与 120 fps 实测 |

## 主架构第二、三节与 SDK 读写契约

下表的图层操作目录为 `src/components/Canvas/layerOperations/`。

| 要求 | 级别 | 代码、证据与差距 |
| --- | --- | --- |
| 命令、交互、文档动作、外部任务四层 | 部分 | `src/commands/registry.ts`、`src/components/Canvas/useSelectionHandler.ts`、`src/document/{transactions,selectionWrite,patchApproval}.ts`。R15 selection-host3.log、mixed2.log。R16 统一判定笔画、选区、移动、变换、曲线和提交状态。见 interaction.test.ts、final/move.log。原生笔标识仍由 V3 管理，直接 store 写和外部任务尚未全部统一 |
| 图层创建、更新、删除、合并、置入、选区、笔画、调整 | 部分 | `stackTransaction.ts`、`mergeTransaction.ts`、`strokeWrite.ts`、`surfaceTransaction.ts`、`placeImage.ts`、`fillLayer.ts`、`src/document/layerProperties.ts`。R10 stack-final.log、R13 edits.log、R15 patch-layer-host.log。曲线是已有调色提交入口。SDK levels、HSL、色彩平衡、破坏性 LUT 和外部确定性 stroke.draw 尚未实现 |
| 单写者、版本、准备和失败回滚 | 部分 | `src/document/transactions.ts`、`historyTraversal.ts`、`transformHistory.ts`、`clearSelectionRuntime.ts`。R15 mixed2.log、strict-final.log。多步跳转按身份逆向补偿，遇冲突冻结。补偿保留单步版本递增，不等于整批离屏 COW 一次发布。R16 的 `dispatchLayerBatch` 已对透明度和混合模式跨层一次发布、单条历史。见 rebuild-final.log。R21 的 `placeImage.ts` 将置入像素、新建层与初始不透明度绑定为一条历史，见 color5.log。R22 的 `batchPlan.ts`、`layerProperties.ts` 和 `localApi.ts` 为属性批处理和独立置入路径分别设限。双层注入故障逆序补偿见 layer3.log。任意像素与结构组合仍拒绝 |
| 日志、检查点和设备失效 | 部分 | `src/document/{layerRecovery,checkpointRetry,clearHistoryRecovery}.ts`、`src-tauri/src/workspace/{sqlite_adapter,layer_recovery,recovery_tiles,pixel_recovery}.rs`。R15 rust2.log、patch-layer-host.log。持久化绝对区域、超预算检查点与小图清空一步撤销。R16 的 `src/components/DeviceRecovery.tsx` 和 `src/stores/deviceRecovery.ts` 在确认后重挂画布，按绑定检查点恢复，损坏日志回退有提示。rust-final.log、rebuild-final.log 验证主动销毁后的设备重建、恢复像素和再次写入。没有绑定恢复点时拒绝替换。R21 的 `src/document/cpuRescue.ts` 支持冻结后另存当前栅格层可读的 CPU 副本，可能不完整。见 unit2.log 与 rebuild.log。R22 的 rebuild3.log 验证重建失败后保留 CPU 副本及重试。真实驱动故障未测 |
| spec、inspect、目标校验和权限 | 部分 | `packages/contracts/access.ts`、`src/document/localApi.ts`、`scripts/v2/patch-stdio.mjs`。R17 patch-jobs.log、patch-layer-jobs.log。按授权返回能力、单位、租约和限制。已提交镜像覆盖观察到的版本与本会话已租用的像素。新置入图层记录内容边界，其他无索引图层返回未知。R22 的 `committedMirror.ts`、`tileChanges.ts` 和 `layerVersions.ts` 记录带版本的脏瓦片，版本缺口回退整层失效。忙态只读已有租约的匹配区域。仍缺完整动态 schema、笔刷和插件目录 |
| snapshot、commit_image、资源租约及 Skysphere | 部分 | `packages/contracts/snapshot.ts`、`src/document/{patch,patchApproval,localApi}.ts`、`src/components/LayerPanel/PatchDialog.tsx`、`src/components/Canvas/canvasUi/skysphereProjection.ts`。R17 patch-ui-jobs.log、patch-layer-jobs.log。选区矩形内的可见图层合成只读，活动图层与 R8 蒙版可单次授权替换或新建图层，陈旧目标拒绝。缺完整合成瓦片池、跨会话固定资产、额外羽化及所有快捷置入方式。全景拒绝普通矩形回贴 |
| Live CLI、授权通道、Headless 和 exec | 未做 | 现有 `scripts/v2/patch-stdio.mjs` 仅隔离 fixture。未开放生产管道或网络。需当前用户 ACL 或私有 socket、令牌、请求超时、显式授权及会话锁；隐藏 Electron GPU 运行与可见应用互斥写入另验 |

## 主架构第四、五节与 SDK 示例

| 要求 | 级别 | 代码、证据与差距 |
| --- | --- | --- |
| 信任、能力、撤权、生命周期 | 部分 | `src/document/trustedTools.ts`、`packages/contracts/access.ts`、`src/document/patchApproval.ts`。R17 jobs.log、patch-ui-jobs.log。固定内置清单、按需加载、分离读和确认写、合成只读、按代次撤权、超时和退出中止、回收监听及租约。审计仅驻内存。无外部代码加载或安全沙箱。通用清单、Worker 重启和扩展面板生命周期未齐 |
| SDK 生成、面板、命令、事件、存储、只读叠层、Worker 资产 | 部分 | `scripts/v2/sdk.test.mjs` 编译三段示例，`packages/contracts/` 维护部分可执行契约。R15 v2-final.log。缺统一代码生成、入门模板、注册和卸载 API、跨窗口可序列化同步、单例 Import Map、错误边界与热重载压力测试 |
| UI 原语与样式约束 | 部分 | `packages/ui-kit/`、`src/components/{Toolbar,LayerPanel,ColorPanel}/`、`scripts/v2/boundaries.mjs`。R18 ui2.log、kit.log。真实数值、滑动、按钮、色块和工具组复用，SchemaPanel 有独立沙盒。尚缺完整主题、弹层、绘画控件及间接依赖检查 |
| 包结构和官方轻插件 | 未做 | 根 Cargo 工作区及部分 contracts 已有。尚缺完整 engine、ui-core、plugin-sdk、mcp-cli、storage 和 native-node 拆包，AI、快捷导出和 ArtBoard 未作为通用插件分发。自定义 WGSL 与陌生代码隔离不属首版 |

## ArtBoard 独立方案与坐标示例

| 要求 | 级别 | 代码、证据与差距 |
| --- | --- | --- |
| 版本、幂等、增量提交与资产持久化 | 已实现 | 仅限 Sutu 内 `packages/contracts/board.ts`、`scripts/v2/board-store.mjs` 隔离原型。R15 v2-final.log 覆盖上传暂停、先 resolve、恢复后拒绝旧版、刷新重试、同 ID 同确认和拒绝旧整板覆盖 |
| 坐标、谱系、三种推送 | 部分 | `packages/contracts/{board,snapshot}.ts`、`src/document/boardContract.test.ts`、`snapshot-example.ts`。支持独立、整图版本、局部补丁身份、蒙版和逆变换校验。仍需真实文档 externalOrigin、左乘变换、有效裁切范围随历史持久化、DPI 不变及跨图批注分组 |
| daemon、AGY 与旧数据适配 | 需外部项目 | 方案第一节的 OS 独占锁、实例校验、Token、Origin、空闲排空、HTTP/WS、四个 MCP 工具、保存/上传/视口/反馈包接口和旧 JSON 兼容均未对接。未访问外部项目 |
| 插件交互、确认与补拉 | 未做 | 依赖 SDK 和服务。需验证批次侧栏、弹窗、拖入、双击、Alt 参考、快捷回传、确认后隐藏、断线补拉。与内部工作区独立 |

## R22 事务、恢复和读取的验收边界

- UI 图层面板和可信 `document.batch` 共用 `commitPlan` 与 `publish`。只有获宿主单独授权的内部调用方能批量写，未给现有外部客户端或 PNG 插件增权。属性批处理限透明度、混合模式，置入新图层自带像素和初始属性走专用事务。超范围整批拒绝，不拆分执行。预算与证据详见实施记录。
- 设备重建先逐层保留可读的栅格副本，再尝试重挂。超预算或编码失败阻止重挂。重建失败保持冻结，原检查点身份发生变化时拒绝重试。本轮实际销毁 GPUDevice，同时用应用内注入模拟再次失效。未模拟真实供电或驱动故障。
- 增量事件报告脏瓦片或整层失效。区域读取必须匹配已有租约和文档版本，未预取的区域明确拒绝。没有在绘画过程中额外读回 GPU，也未建立任意区域的全量 CPU 镜像。

## R23 可交付范围与审阅

- 普通画布在同一文档的恢复重试耗尽时常驻提示。退出仍强制持久化，失败停留并提供重试、取消和另存后继续编辑。内联画板仍由原有整板退出路径负责。R23 的 exitfault.log 核对失败前后检查点、脏标记、历史和重开像素，系统另存对话框只做了模拟返回测试。
- 审阅发现共享格式直接写入会截断旧稿。桌面 ORA/PSD 改为同目录临时文件同步后替换，拒绝只读文件和符号链接。atomic.rs 验证写到一半失败时旧文件仍完整。未验证断电、目录同步、硬链接、ACL 或扩展属性继承。未改其他导出或画板数据库的写法。
- 共享格式对不超过 1 MiB 的 RGB 来源 ICC 校验声明长度、签名和标签边界。8 位 RGB PSD 使用 8BIM 1039，ORA 使用 Sutu 私有 sutu/source.icc。文档、指纹和桌面 SQLite 恢复点携带来源字节。来源标签不触发工作色域转换，不保证编辑后颜色外观或第三方 ORA 兼容。未覆盖 .sutu 画板表、高位深与任意 ICC 转换。
- 仅内置 PNG 工具在成功快照后可申请一次写入，暂存或提交失败消耗授权，快照过期释放会话。置入新层及初始透明度在历史发布前后核对授权、文档、图层和选择，故障补偿。其他结构组合仍拒绝。检查阻止 UI kit 依赖宿主包根和插件深层导入 UI 实现。静态边界和可信注册不提供不可信代码隔离。
- 本轮复查覆盖退出与后台持久化、格式路径和内存接口、重开、写入授权、混合动作和依赖方向。证据为 `artifacts/v2/functional-kFj7SN/summary.json` 和实施记录中的专项。真实用户文档、硬件、其他宿主未参与。

## 下一批独立交付的完成条件

1. **事务和恢复**。继续收敛尚能绕过仲裁的直接 store 写。自动填充与选区、像素与结构混批需要共享离屏预算及失败销毁，不能靠多步撤销伪装为原子提交。R22 已覆盖重建期间再次失效与保留副本，R23 已验证普通画布恢复失败后取消退出。仍需验证设备丢失后的完整提交态重建及更广的读隔离。CPU 抢救层不能保证是最终提交像素。无需引入无限历史。
2. **控制面和 SDK**。内置 PNG 与选区合成垂直路径已覆盖。下一步需要补未覆盖写路径的增量边界和收缩后精确内容范围、可恢复游标与独立客户端身份和取消协议、通用受信任清单及面板资源释放。未开放真实文档的外部通道。UI 和色彩可以独立推进。
3. **独立产品工作**。继续迁移弹层与绘画控件，补完整主题和视觉基准。用标准参考转换核对 ICC 读写和高位深误差。ArtBoard 先在仓库内完成几何历史与旧格式样本，再按独立授权对接。不要把上述工作并入原生输入基准或默认切换。
4. **实机前的软件依赖**。平台跟踪导出器须证明每帧首次包含目标输入，并提供可独立核验的显示身份链。若宿主公共 API 无法证明，停止在未测，不安排无效实笔跑分。需要 Windows 构建环境的工作也不能由 Mac 静态检查代替。

### 原文剩余范围和依赖

- 当前分支可独立完成的原文工作依次为未纳入写者的编辑、失效后的完整提交态重建、精确内容范围与增量读隔离、通用可信工具面板释放、公共控件迁移和工作色域转换。既有受控功能本轮未发现需扩大忙态镜像的阻塞。生产 Live CLI 和插件执行仍需专门的权限与生命周期实现，本轮未开放。
- 共享格式和 Sutu 内部几何历史可用生成样本验证。外部 ArtBoard 服务、AGY 数据和真实插件联调需要另行授权。Windows 原生构建依赖 MSVC 和 SDK。实笔和显示校准依赖相应硬件。正式切换后的进程拆分、打包和迁移依赖前述双端门禁。
- 多个并行活动渲染器、无限深度撤销、任意第三方不可信代码运行不作为本次验收条件。没有新增个人文档或网络通道。

## 两类验收分别判定

### Tauri 功能复验，无需数位板

在有本地编译工具和锁定依赖的仓库根目录执行一次 `node scripts/v2/acceptance.mjs --functional`。R21 已在 Mac 执行。R22 另行执行了置入、故障及重建专项，见实施记录。脚本打印独立的 `artifacts/v2/functional-*/`。查看 summary.json 的 head、dirty、tauri 与六个 steps，并保留同目录日志。它使用带测试入口的 Tauri 构建和隔离生成数据，不依赖个人画稿。依次检查构建、色卡与实际快速导出、新图层像素和透明度一次撤销及强制重开、局部置入确认和撤权、带来源 ICC 的 ORA 重开、显示 LUT 隔离、设备销毁后的 CPU 副本和恢复。Apple 平台额外通过 ImageIO 读取嵌入配置。真实故障、系统另存对话框、签名安装包和物理呈现均不在覆盖范围。任何步骤失败检查对应日志。成功只表示这组 Tauri 功能通过，electronReplacement 仍为 blocked。

### Electron 替换前的平台研发

**R26 Electron 纹理交接。** [离屏 WebGPU 实测](native-final.md)确认 Electron 45.8.2 的 macOS OSR 共享句柄可导入 Metal。三个合成版本在真实 drawable 中匹配，错误版本被拒绝，5 份租约全部释放。没有公开生产端栅栏，显示回执均为 0。默认 Sutu 画布、物理输入和 Tauri 对照仍未获得可用链路。没有新增可交给用户的实笔步骤。

**R25 原生最终交换链。** [可行性与 Windows 验证设计](native-final.md)。独立 Metal 窗口中 IOSurface 共享、跨队列事件等待、最终 drawable 拷贝和三个像素标记均通过。三个 addPresentedHandler 回执的 presentedTime 均为 0。独立程序已拒绝这组显示证据。没有拿到应用 WebGPU 纹理、真实显示或物理输入证据。现有宿主和验收结论不变。

**R24 的平台结论。** 已在 `21b1f398` 上核对两个宿主的公开能力与源码。保留 Tauri，暂缓邀请用户测试。常规跟踪开关即使增加事件数量，也无法把预测的显示时间变成实际回执。没有安装或编译浏览器。复核入口与 8K 诊断见 [实施记录](implementation.md)。

- 当前 Electron 45.8.2 运行时报告 Chromium 156.0.8078.159，与 [DEPS](https://github.com/electron/electron/blob/v45.8.2/DEPS) 一致。[Mac 合成输出](https://github.com/chromium/chromium/blob/156.0.8078.159/gpu/ipc/service/image_transport_surface_overlay_mac.mm#L310-L340) 采用 1500 微秒锁存余量预测下一个或更晚的显示时刻，启动时还可能使用锁存时刻。[CA 协调器](https://github.com/chromium/chromium/blob/156.0.8078.159/ui/accelerated_widget_mac/ca_layer_tree_coordinator.mm#L284-L299) 将该值写入 feedback.timestamp 并标注 kHWCompletion。该路径上的标志、now_to_display 或 Viz 回调均不能证明实际呈现。Electron 的 beginFrameSubscription 交付图像与脏矩形，WebFrame token 标识网页框架，均没有最终 drawable 的显示身份。
- [上游 WebKit 参考](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/html/canvas/GPUCanvasContextCocoa.mm#L820-L853) 用 MachSendRight 交付显示缓冲区，委托给图层并循环复用 frameIndex。这里的 present 不提供系统最终显示回调。上游文件 SHA-256 为 d3903e4927ead87d7527cb7f587e19dab536b93dac8bc23431a057c7c1695bbb，不能推断本机系统二进制完全相同。本机公开 WebKit SDK 215 个顶层头文件未找到相应标识或回调，结合 R20 实测尚无可用链路。
- 原生 Metal 允许真实所有者在同一 CAMetalLayer 生命周期内用 drawableID 和 addPresentedHandler 获取 presentedTime。ID 可为 0，时间为 0 表示没有呈现或被跳过。应用无法从现有 WebView 取得该最终对象。独立窗口、共享离屏纹理或旁路叠层都不能证明原内容已显示。
- **下一步最小工程决策**。先向平台侧确认能否提供系统合成器对指定表面更新的实际显示回执及跨进程内容映射。若有，才值得在专用构建机上分别准备 WebKit 和 Chromium/Electron 完整源码、工具链、符号及独立输出目录，验证两种构建与交付版本的对应关系。只给浏览器加 marker 不能解决终点缺失。若无供应商回执，优先单独评审原生最终交换链。在两个宿主上各验证一个零拷贝纹理交接、生产者同步栅栏、窗口代次、真实最终合成、非零回执和主动丢弃样本，禁止靠逐帧 CPU 读回。WKWebView 无共享纹理导出时还需要引擎或宿主渲染边界改造。此路径改变了实际显示链，必须重建双端基线。
- **开始手验的最低条件**。目标平台两宿主可安装且后端自检正确，隔离采集端到端自动预演能逐跳复核首个可见输入、正确拒绝丢弃与错配，并且固定负载输出一致。预演数据永不计入实笔结果。正式替换还需双平台同机实笔、延迟与尾延迟、丢包背压、窗口焦点、保存导出和全部 Phase 0 判据。当前没有满足最低条件的平台。

以下是正式证据要求。

1. 两端均须由保留原绘制路径的引擎跟踪构建记录输入序号、内容版本、窗口代次和首次包含该笔迹的画布提交。沿合成树逐跳传递可回查的标识，保留丢帧、遮挡、重用和同帧多输入关系。不得按时间最近配对。
2. macOS 需在 WebKit GPU 进程和 Chromium Viz 的实际输出端，把画布资源、合成帧、最终 CAMetalLayer 与 drawable 身份相连，记录目标进程、显示器、非零 presentedTime 和系统原始跟踪。Windows 需在 WebView2 和 Chromium 的合成端导出帧令牌、目标 HWND 代次、交换链和 Present 序号，再与 ETW 的实际 displayed 事件及 QPC 对应。若系统 WebView 无法插桩，需有可验证的供应商跟踪支持，或另行开发由原生宿主拥有最终交换链的方案并重新建立两端基线。独立测试窗口无法证明现有宿主行为。
3. 完成条件为独立解析器从原始跟踪重建以上链路、校准单调时钟并报告残差，拒绝缺失、重复、错误窗口、跨代次、零时间、合成或无法核实的记录。通过丢帧及错配负例、固定回放和下述实笔对照后才能讨论迁移。没有更改绘画分组、着色器舍入或门禁。

## 集中人工验收脚本

**当前暂缓用户实笔验收。** 下列第一段是开发环境和证据链预检。只有审计者能从同一份原始跟踪独立还原内容标记、窗口代次、合成表面和真实呈现，且两端固定回放通过，才执行第二段。两平台分别在本机运行，禁止借用另一台机器的采集数据。

### 开发预检

在同一干净提交的隔离测试环境安装锁定依赖。Windows x64 用装有 MSVC、Windows SDK、WebView2、WinTab 驱动和 PresentMon CLI 的开发者 PowerShell，另跑 `pnpm lint:rust`。Mac 用带 Xcode、Rust 和 Node 头的终端。每步检查退出状态，失败就保留日志并停止该平台的正式计时。

```sh
git status -sb
git rev-parse HEAD
pnpm install --frozen-lockfile
pnpm --dir apps/desktop install --frozen-lockfile
```

Windows x64 执行 `node apps/desktop/build-win.mjs`，macOS 执行 `sh apps/desktop/build-mac.sh`。随后执行 `node scripts/v2/trace-host.mjs --check` 和 `node scripts/v2/pair.mjs`。前者在 Mac 读取独立窗口的 Metal drawable，在 Windows 核对 PresentMon 参数。后者是非计时模拟负载。开发者核对 `artifacts/v2/pair-*/summary.json` 的两个退出状态、1100 个输入、引擎、110 条历史、撤销重做、20 项任务和两类重叠，并另执行 `node scripts/v2/compare-snapshots.mjs artifacts/v2/pair-实际后缀`。它核对真实写入区间重叠与恢复内容，逐像素不等会单独失败。没有事先冻结的误差界限时不得自动接受差异。

### 双宿主实笔与呈现

1. 开发者准备平台内容跟踪和两个终端。记录提交号、GPU 与驱动、数位板及驱动、系统、显示刷新率和缩放、电源与工作色域。终端一运行 `node scripts/v2/acceptance.mjs --capture`，按 Tauri、Electron 顺序启动隔离窗口。保存打印的 pair 路径、宿主 PID 和 profile。确认实际后端为 Windows wintab 或 Mac macnative。
2. 每端进入 Capture ready 后，先从系统跟踪确认持有目标交换链或 drawable 的进程。终端二运行 `node scripts/v2/trace-host.mjs --record 12345 600`，把 12345 换为该进程 PID。宿主 PID 未必是合成进程。Mac 输出 metal.trace、toc.xml、metal.trace.zip，Windows 输出 present.csv，均在各自的 `artifacts/v2/platform-*/`。录制结束后 Mac 可运行 `python3 scripts/v2/metal-tables.py artifacts/v2/platform-实际后缀`，保留 tables-*/diagnostic.json 和原始表。必须同时开启内容身份导出及原始系统记录。CSV 的 CPUStartQPC、帧时长、时间邻近、GPU 完成、rAF、截图及零值均不能替代显示事件。没有可信身份导出时停在这里。
3. 仅这一步和下一步需要实际持笔。Shift+F7 建立 8192² 双笔刷湿边场景，预热 10 笔，Shift+F8 开始。每组 10 笔中第 1、6 笔轻压长线，其余快速短线，正常收笔，共 10 组。遵守 Pause/GO，最后等 Shift+F9 提示再按键。确认 Saved 和入口文件后关闭窗口。对第二宿主重复，检查跟踪覆盖全部测量。笔记本按需加 Fn。
4. 另用非计时隔离画布核对压力、倾角、快速抬笔、移窗、跨屏 DPI、失焦、过载取消、驱动中断、关窗重开。记录漏笔、粘笔、混源、主观手感和一笔一条历史，核对撤销重做及导出重开。真实断电、磁盘耗尽和设备故障不安排在本次操作中。
5. 开发者按[实施记录](implementation.md)在 pair 目录生成每端的 `HOST-trace.json` 和 `HOST.trace.zip`。保留 summary.json 指向的两份原始入口，使用 `node scripts/v2/acceptance.mjs --review artifacts/v2/pair-实际后缀`。核对 review-*/comparison.json 或 rejected.json 和原始对应关系。每端 100 笔按 down、中间 move、up 取 300 样本，同平台九项 P50/P95/P99 均不得退化，另列 12 ms 目标和校准误差。没有自动迁移许可。
