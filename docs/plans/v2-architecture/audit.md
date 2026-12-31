# Sutu v2 架构审计与集中验收

审计基线为本地分支 `v2/architecture-refactor` 的第十八轮，起点 `b4b6d175`。本文与 [实施记录](implementation.md) 配套。主架构是候选目标，SDK 是草案。每行的「已实现」只覆盖该行描述的范围。证据缩写 Rn 指 `/Users/apple/CodeProjects/sutu/artifacts/v2/macos/round<n>/`，旧轮次保留当时的构建和结果。命令均从仓库根目录运行。没有实际证据的条目不计通过。

**结论**　保留 Tauri。正式迁移还缺内容帧到实际显示的可审计关联、两平台实笔对照和分平台像素容差。软件层也仍有独立交付，不能把剩余工作归结为手感验收。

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
| 实笔到 Present、固定混合负载、预热、相同输入、历史和导出 | 待真机门禁 | `scripts/v2/{workload,record-ingress,clock,pair,evidence,join-present,pen-baseline}.mjs`。R15 replay.log 重审 R3 模拟采集。两个 1100 点引擎序列相同，首个不同像素 (2914,2540)，绿色 138 与 139。修复先前同引擎判定只看首笔标志的问题。R15 negative.log 拒绝用模拟报告做实机审查。无平台内容关联导出器，12 ms 目标也未测 |
| 画笔、橡皮、缩放、导出、变换与跨瓦片 | 部分 | `e2e/`、`playwright.gpu-stress.config.ts`、`scripts/v2/merge-bands-probe.mjs`。R6 e2e.log、R14 bands.log、R15 move.log。须独立核对真实 GPU 适配器与闪烁 |
| 格式核心、ABR/WASM、Cargo | 已实现 | `Cargo.toml`、`crates/sutu-core-formats`、`crates/sutu-abr-wasm`、`crates/sutu-formats-wasm`。R3 formats1.log、workspace-check.log、wasm-abi-final.log。六成员根工作区和原文件契约。未将链接器、包体优化或 ICC 算作通过 |
| 全局画布入口退役 | 部分 | `src/document/{actions,interactionActions,surfaceActions}.ts`、`src/commands/registry.ts`、`scripts/v2/legacy-uses.json`。源码 19 处限类型和 DEV，`node scripts/v2/check-production.mjs` 检查生产分块，R15 bundle.log。旧驱动仍使用开发绑定，未移除所有其他运行时探针。字符串检查不能排除动态拼接 |
| Main、UtilityProcess、Sandbox Renderer，统一 Chromium/Dawn | 待真机门禁 | `apps/desktop/` 为隔离原型。未切换默认宿主，未实现完整 UtilityProcess 文件、存储和插件后台所有权。须先通过双平台对照 |
| 内部多画布、退出、会话独占 | 部分 | `src/stores/artboard.ts`、`src/artboard/content/openCanvasCapture.ts`、`src/appExitPersistence.ts`、`src/stores/{desktopPersistenceQueue,desktopSwitch,switchDrafts}.ts`、`src-tauri/src/workspace/{sutu_sessions,sutu_tiles}.rs`。R10 wal.log、R15 switch-host.log。切换草稿是额外保护，不能取代 .sutu 会话。缺统一驻留资源清退和 Electron Main 关闭仲裁 |
| 工作精度和色彩 | 部分 | `packages/engine/pngColor.ts`、`src/document/patchApproval.ts`、`PatchDialog.tsx`。v1 置入为 sRGB 非预乘 RGBA8、R8 覆盖率。R18 patch-ui-retry.log 识别带 ICC 的生成样本并提示降级，未证实高精度工作空间及各平台 ICC 变换精度 |
| ICC、lcms2、显示专用 LUT | 部分 | `packages/engine/displayLut.ts`、`src/gpu/displayProof.ts`、`shaders/displayProof.wgsl`。R18 proof-final.log、viewport.log 验证 17³、33³、65³ 色卡、视口开关、导出隔离和按住取色。缺 lcms2、ICC 写回、物理屏幕校准与 120 fps 实测 |

## 主架构第二、三节与 SDK 读写契约

下表的图层操作目录为 `src/components/Canvas/layerOperations/`。

| 要求 | 级别 | 代码、证据与差距 |
| --- | --- | --- |
| 命令、交互、文档动作、外部任务四层 | 部分 | `src/commands/registry.ts`、`src/components/Canvas/useSelectionHandler.ts`、`src/document/{transactions,selectionWrite,patchApproval}.ts`。R15 selection-host3.log、mixed2.log。R16 统一判定笔画、选区、移动、变换、曲线和提交状态。见 interaction.test.ts、final/move.log。原生笔标识仍由 V3 管理，直接 store 写和外部任务尚未全部统一 |
| 图层创建、更新、删除、合并、置入、选区、笔画、调整 | 部分 | `stackTransaction.ts`、`mergeTransaction.ts`、`strokeWrite.ts`、`surfaceTransaction.ts`、`placeImage.ts`、`fillLayer.ts`、`src/document/layerProperties.ts`。R10 stack-final.log、R13 edits.log、R15 patch-layer-host.log。曲线是已有调色提交入口。SDK levels、HSL、色彩平衡、破坏性 LUT 和外部确定性 stroke.draw 尚未实现 |
| 单写者、版本、准备和失败回滚 | 部分 | `src/document/transactions.ts`、`historyTraversal.ts`、`transformHistory.ts`、`clearSelectionRuntime.ts`。R15 mixed2.log、strict-final.log。多步跳转按身份逆向补偿，遇冲突冻结。补偿保留单步版本递增，不等于整批离屏 COW 一次发布。R16 的 `dispatchLayerBatch` 已对透明度和混合模式跨层一次发布、单条历史。见 rebuild-final.log。仍缺像素和结构混批的离屏预算控制 |
| 日志、检查点和设备失效 | 部分 | `src/document/{layerRecovery,checkpointRetry,clearHistoryRecovery}.ts`、`src-tauri/src/workspace/{sqlite_adapter,layer_recovery,recovery_tiles,pixel_recovery}.rs`。R15 rust2.log、patch-layer-host.log。持久化绝对区域、超预算检查点与小图清空一步撤销。R16 的 `src/components/DeviceRecovery.tsx` 和 `src/stores/deviceRecovery.ts` 在确认后重挂画布，按绑定检查点恢复，损坏日志回退有提示。rust-final.log、rebuild-final.log 验证主动销毁后的设备重建、恢复像素和再次写入。没有绑定恢复点时拒绝替换。真实驱动故障未测 |
| spec、inspect、目标校验和权限 | 部分 | `packages/contracts/access.ts`、`src/document/localApi.ts`、`scripts/v2/patch-stdio.mjs`。R17 patch-jobs.log、patch-layer-jobs.log。按授权返回能力、单位、租约和限制。已提交镜像覆盖观察到的版本与本会话已租用的像素。新置入图层记录内容边界，其他无索引图层返回未知。仍缺完整动态 schema、笔刷和插件目录 |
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

## 下一批独立交付的完成条件

1. **事务和恢复**。继续收敛尚能绕过仲裁的直接 store 写。自动填充与选区、像素与结构混批需要共享离屏预算及失败销毁，不能靠多步撤销伪装为原子提交。补未预取区域的已提交镜像、无恢复点时保全可读 CPU 内容、重建过程中再次丢失设备及重试耗尽后的退出测试。无需引入无限历史。
2. **控制面和 SDK**。内置 PNG 与选区合成垂直路径已覆盖。下一步需要所有像素写路径的增量边界、可恢复游标与独立客户端身份和取消协议、通用受信任清单及面板资源释放。未开放真实文档的外部通道。UI 和色彩可以独立推进。
3. **独立产品工作**。继续迁移弹层与绘画控件，补完整主题和视觉基准。用标准参考转换核对 ICC 读写和高位深误差。ArtBoard 先在仓库内完成几何历史与旧格式样本，再按独立授权对接。不要把上述工作并入原生输入基准或默认切换。
4. **实机前的软件依赖**。平台跟踪导出器须证明每帧首次包含目标输入，并提供可独立核验的显示身份链。若宿主公共 API 无法证明，停止在未测，不安排无效实笔跑分。需要 Windows 构建环境的工作也不能由 Mac 静态检查代替。

## 集中人工验收脚本

入口为 `node scripts/v2/acceptance.mjs --help`。当前只验证了说明、拒绝模拟对照以及各解析器夹具。下列脚本供平台跟踪链完备后使用。两平台分别按同一流程执行一次，不会主动连接另一设备。

1. 仅使用隔离测试数据和干净的相同提交。记录 GPU、驱动、设备、系统、刷新率、缩放、电源和工作色域。安装锁定依赖，macOS 用 `sh apps/desktop/build-mac.sh`，Windows x64 用 `node apps/desktop/build-win.mjs`。先单独运行 `node scripts/v2/pair.mjs` 留下非计时合成回放，核对每端导出及单笔历史。跨端差异按事先冻结的平台阈值独立评审。
2. 启动经过验证的 OS 跟踪，再运行 `node scripts/v2/acceptance.mjs --capture`。此模式会启动隔离的本地开发宿主，顺序为 Tauri、Electron。确认 Windows WinTab 或 macOS macnative 的实际来源。看到 Capture ready 后 Shift+F7 建立 8192² 双笔刷湿边场景，预热 10 笔，Shift+F8 正式开始。每组 10 笔中第 1、6 笔轻压长线，其余快速短线，正常收笔，遵守 Pause/GO。完成 100 笔再按 Shift+F9，确认打印入口文件后关闭。两端均检查每十笔后台导出和自动保存与绘画重叠。
3. 独立非计时会话检查压力、倾角、快速抬笔、失焦、移窗、跨屏 DPI、过载取消、驱动中断、关窗重开。检查每笔仅一条历史，撤销、重做、导出和再次打开一致。记录漏笔、粘笔、混源和主观手感。不要用真实画稿试验。
4. 在输出的 pair 目录放入 `tauri-trace.json`、`electron-trace.json`、`tauri.trace.zip`、`electron.trace.zip`。保留两个原始会话和 summary.json，跟踪格式见 [实施记录末尾](implementation.md) 与 `scripts/v2/evidence.mjs`。macOS 需要实际 drawable 的 presentedTime，Windows 需要同交换链的 ETW Displayed QPC 与 Presented 状态。不能用 GPU 完成、rAF 或最近时间点替代。
5. 执行 `node scripts/v2/acceptance.mjs --review artifacts/v2/pair-实际目录后缀`。脚本校验采集身份、归档摘要、帧关联和对照条件。成功时在新建的 review 目录保存两份输入和 comparison.json。缺失、复用、合成、不配对或退化均不放行。审核原始跟踪来源、对应关系及误差后，逐平台比较 down、move、up 各 P50/P95/P99，九项均不得退化，12 ms 单列。脚本始终不自动批准迁移。真实断电与磁盘耗尽不属于本次实笔流程。
