# Issue #161 Nano Banana AI 生成功能计划（v2）

**日期**: 2026-03-04
**状态**: Draft（待评审，已补充选区/Floating Panel/分辨率与 Ratio 约束）
**关联 Issue**: `#161`
**目标分支**: `feat/161-nano-banana-ai`

ps 插件地址： F:\CodeProjects\BananaTools\PSBananaUXP

## Implementation Plan

## 1. 直接结论

本期按“**先做稳定可用的最小闭环，再保留扩展点**”推进，范围严格锁定为：

1. 在全局顶部工具栏右上角新增 Nano Banana 入口按钮，图标使用 `lucide-react` 的 `Banana`。
2. AI 生成功能面板采用 **Floating Panel**（统一 `PanelLayer + FloatingPanel + usePanelStore` 体系），不是遮罩式 modal。
3. 生成功能仅支持两种模式：`Text to Image`（文生图）与 `Image to Image`（图生图）。
4. **补齐选区支持**：对齐 PS 插件 `selection_mode` 语义，支持“按选区导出/导入”。
5. 分辨率仅支持 `1K / 2K / 4K`，并提供 `Smart Ratio`，ratio 计算与传递口径对齐 PS 插件。
6. 提供 `Prompt Preset` 管理（新增、保存、重命名、删除、应用）。
7. 提供 API Provider 管理，但仅支持四类 Provider：`gemini` / `openrouter` / `yunwu` / `gptgod`。

---

## 2. 现状与参考基线

### 2.1 当前 Sutu 代码事实

1. 全局顶部工具栏位于 `src/components/Toolbar/index.tsx`，右侧已存在 `canvas-actions` 区（画布尺寸、快速导出）。
2. 已有完整浮动面板基础设施：`src/components/UI/PanelLayer.tsx`、`src/components/UI/FloatingPanel/*`、`src/stores/panel.ts`。
3. 设置持久化统一由 `src/stores/settings.ts` 管理，具备默认值、加载合并、迁移与保存流程。
4. i18n 规范完整，`en-US/zh-CN` 已覆盖工具栏与弹层常用键，适合新增 `toolbar.ai.*` 与 `aiGenerator.*` 命名空间。
5. 现有 `QuickExportPanel` / `CanvasSizePanel` 提供了“参数输入 + 导图回写 + toast”的可复用交互模式。

### 2.2 Photoshop 插件参考点（PSBananaUXP）

1. Provider 配置模型与 URL 规则在 `api_providers.js`，已覆盖本需求四类 provider 的 endpoint 与鉴权差异。
2. Prompt Preset 管理在 `presets_manager.js`，模型简单清晰（`name + prompt`，支持 CRUD）。
3. 生图分流在 `image_generator.js`，按 provider 类型构建 payload，并按 provider 返回格式提取图片。
4. UI 行为在 `main.js + index.html`，已验证：
   - 文生图 / 图生图切换
   - 分辨率 `1K/2K/4K`
   - `Smart Ratio`
   - `selection_mode`
   - 预设管理与 provider 配置测试。

---

## 3. 需求冻结（本次计划口径）

### 3.1 功能目标

1. 入口：全局工具栏右上角新增 Banana 按钮，点击打开“AI 生成 Floating Panel”。
2. 面板形态：AI 生成器作为 `ai-generator-panel` 挂入 `PanelLayer`，支持拖拽、折叠、关闭、层级管理。
3. 生成模式：
   - `text2img`：仅提交 prompt。
   - `img2img`：提交 prompt + 当前画布图像输入（支持按选区裁切）。
4. 选区支持（新增硬约束）：
   - 增加 `selectionMode` 开关（默认 `true`，对齐 PS 插件）。
   - `selectionMode=true` 且存在选区时：导出选区区域作为图生图输入，并记录选区 bounds。
   - `selectionMode=true` 且无选区时：回退到整画布，并给出轻提示。
   - 结果导入时若有有效选区 bounds，优先按选区区域回写到新图层。
5. 分辨率与 ratio（新增硬约束）：
   - 分辨率只允许 `1K/2K/4K`。
   - UI 提供 `Smart Ratio` 按钮。
   - ratio 计算规则与 PS 插件一致：优先选区宽高比，回退画布宽高比。
   - ratio 传递规则保持 provider 适配差异（Gemini/Yunwu/OpenRouter/GPTGod）。
6. Prompt Preset：
   - 列表展示
   - 新增
   - 覆盖保存
   - 重命名
   - 删除
   - 点击应用到输入框
7. Provider 管理：
   - 可添加 provider 实例（类型必须属于 4 类）
   - 可编辑 `name/apiKey/baseUrl/model/type`
   - 可删除实例
   - 可设置当前激活 provider
   - 支持“连接测试”
8. 结果回写：生成成功后导入当前文档新图层，命名例如 `AI Generated <time>`。

### 3.2 非目标（本 Issue 不做）

1. 不做多图图生图（Source/Reference 双图或多图模式）。
2. 不做搜索网络模式（search_web）。
3. 不做 Seedream、ComfyUI、本地工作流。
4. 不做统一快捷键命令接入（本期先无专属快捷键）。
5. 不做 iPad 端 UI/调用适配。

---

## 4. 方案对比与选型

### 方案 A（推荐）：前端直连 Provider + 抽象适配层

思路：

1. 在前端新增 `ai/provider-adapters` 与 `ai/client`，由 TS 直接发起 `fetch`。
2. 通过统一 `ProviderKind` + `buildRequest/parseResponse` 适配不同 provider 协议。
3. 生成到图片后复用现有前端导图能力写入新图层。

优点：

1. 改动集中在前端，落地快。
2. 与 PSBananaUXP 迁移路径一致，语义对齐成本低。
3. 可快速验证产品交互与参数模型。

缺点：

1. 依赖 WebView 网络兼容性与 CORS 行为。
2. API Key 存在前端运行时内存（虽写入本地设置，不会入仓库）。

验证方式：

1. 四类 provider 各执行 text2img 与 img2img 冒烟。
2. 错误码、超时、空图返回都有 UI 提示与日志可定位。

### 方案 B：Rust 代理调用 Provider（前端只传参数）

思路：

1. 前端通过 Tauri `invoke` 调 Rust 命令。
2. Rust 统一处理网络请求、超时、重试与响应解析。

优点：

1. 避免前端 CORS 风险。
2. 密钥处理更收敛，安全边界更清晰。

缺点：

1. 改动面更大，联调成本更高。
2. 本期只为 #161 最小闭环，实施周期偏长。

验证方式：

1. Rust 单测 + 前端集成验证。
2. Windows/macOS 双平台检查网络行为差异。

### 方案 C：先只实现 Gemini，再补其余 Provider

优点：

1. 初次交付最快。
2. 风险最低。

缺点：

1. 不满足当前明确需求（必须四类 provider）。
2. 后续补齐会造成二次架构改动与重复测试。

**结论**：本期选择方案 A。并在代码结构中预留 transport 抽象，后续可平滑升级到 Rust 代理。

---

## 5. 详细设计（推荐实现）

### 5.1 UI 入口与 Floating Panel 接入

目标文件（新增/修改）：

1. `src/components/Toolbar/index.tsx`
2. `src/components/Toolbar/Toolbar.css`
3. `src/stores/panel.ts`
4. `src/components/UI/PanelLayer.tsx`
5. `src/components/AIGeneratorPanel/AIGeneratorPanel.tsx`（新）
6. `src/components/AIGeneratorPanel/AIGeneratorPanel.css`（新）
7. `src/components/AIGeneratorPanel/index.ts`（新）

设计要点：

1. Toolbar 右上角 `canvas-actions` 区新增 Banana 按钮（title 走 i18n）。
2. 按钮触发 `usePanelStore.openPanel('ai-generator-panel')`。
3. 在 `panel` 注册表增加 `ai-generator-panel` 默认几何与标题；在 `PanelLayer` 注册组件。
4. 面板布局分为三块：
   - 生成区：模式切换、prompt 输入、生成按钮
   - Prompt Preset 区：下拉 + CRUD
   - Provider 区：实例选择、字段编辑、测试连接、增删

### 5.2 数据模型与持久化

目标文件（新增/修改）：

1. `src/stores/settings.ts`
2. `src/stores/__tests__/settings.test.ts`
3. `src/types/ai.ts`（新，建议）

建议模型：

1. `ProviderKind = 'gemini' | 'openrouter' | 'yunwu' | 'gptgod'`
2. `AiProviderConfig = { id, name, kind, apiKey, baseUrl, model, enabled }`
3. `AiPromptPreset = { id, name, prompt, updatedAt }`
4. `AiGenerationSettings = { activeProviderId, providers, presets, lastPrompt, lastMode, selectionMode, resolution }`

持久化策略：

1. 并入 `settings.json`（`PersistedSettings` 增加 `aiGeneration` 字段）。
2. `_loadSettings` 做容错 merge，旧配置自动补默认值。
3. 写入时不打日志泄露 key；UI 展示 masked key。

### 5.3 选区 / 分辨率 / Smart Ratio 契约

目标文件（新增/修改）：

1. `src/components/AIGeneratorPanel/AIGeneratorPanel.tsx`
2. `src/components/Canvas/useGlobalExports.ts`（复用/扩展导出能力）
3. `src/stores/selection.ts`（仅复用读取，不改核心语义）
4. `src/utils/ai/ratio.ts`（新，建议）

设计要点：

1. 分辨率枚举固定：`'1K' | '2K' | '4K'`。
2. `Smart Ratio` 行为：点击后基于当前上下文计算 ratio 并刷新展示。
3. ratio 计算函数：
   - 有效选区时：`ratio = selectionWidth:selectionHeight`（约分后字符串）。
   - 否则：`ratio = canvasWidth:canvasHeight`（约分后字符串）。
4. `img2img + selectionMode=true + hasSelection`：
   - 导出选区范围图像作为 inputImage。
   - 保存 `selectionRegion` 供导入阶段使用。
5. 导入阶段：
   - 有 `selectionRegion` 时按 region 回写。
   - 否则按全画布导入。

### 5.3.1 图生图输入压缩策略（对齐 PS 插件，含效率优化）

直接结论：

1. v1 默认采用与 PS 插件一致的方案：**先缩放到 `maxSize`，再编码为 WebP，再传输**。
2. 在不改变用户心智的前提下，增加一层“轻量自适应降载”，用于大图超限时自动降 payload，优先保证成功率与响应速度。

效率评估（结论）：

1. `PNG`：编码快、细节保真，但体积显著偏大，网络耗时高。
2. `AVIF`：体积更小，但编码开销高，兼容性与稳定性在 provider 侧不如 WebP。
3. `WebP`：压缩比、编码耗时、兼容性三者平衡最佳，最适合作为默认输入格式。

参数设计（对齐 PS）：

1. `img2imgExport.maxSize`：默认 `2048`（长边限制）。
2. `img2imgExport.quality`：默认 `80`（WebP 质量）。
3. `img2imgExport.selectionMode`：默认 `true`（沿用本计划选区语义）。

处理流程（img2img）：

1. 先确定输入区域：`selectionMode && hasSelection` 使用选区，否则使用整图。
2. 保持宽高比，将输入图缩放到长边 `<= maxSize`。
3. 以 `image/webp` 编码，质量 `quality/100`。
4. 若编码后 payload 超过软阈值（建议 2MB）：
   - 质量阶梯降级：`80 -> 70 -> 60`；
   - 仍超限则执行一次尺度降级（例如 `0.85x`），避免请求失败。
5. 以 `data:image/webp;base64,...` 注入 provider payload。
6. 若 provider 明确返回不支持 `webp`，自动单次回退为 `png` 重试（同样受 `maxSize` 限制）。

### 5.4 Provider 协议适配层

目标文件（新增）：

1. `src/ai/providerRegistry.ts`
2. `src/ai/providerAdapters/geminiAdapter.ts`
3. `src/ai/providerAdapters/yunwuAdapter.ts`
4. `src/ai/providerAdapters/openrouterAdapter.ts`
5. `src/ai/providerAdapters/gptgodAdapter.ts`
6. `src/ai/aiImageClient.ts`

设计要点：

1. 统一输入：
   - `prompt`
   - `mode: text2img | img2img`
   - `inputImageBase64?`
   - `provider config`
2. 每个 adapter 负责：
   - endpoint URL 组装
   - headers 组装
   - payload 构建（text2img/img2img 分支）
   - 响应图片提取（base64 或 URL）
3. 分辨率与 ratio 的 provider 对齐规则（与 PS 插件一致）：
   - `gemini` / `yunwu`：在 `generationConfig.imageConfig` 中传 `aspectRatio + imageSize`。
   - `openrouter`：在 `image_config` 中传 `aspect_ratio + image_size`。
   - `gptgod`：ratio 追加到 prompt（`Aspect Ratio: x:y`）；若命中官方默认模型，`2K/4K` 按 PS 插件规则切换到对应模型后缀。
4. `img2img` 输入图片默认使用 WebP base64（遵循 5.3.1 预处理），并保留一次 PNG 回退。
5. 客户端统一错误类型：
   - `E_PROVIDER_CONFIG_INVALID`
   - `E_HTTP_NON_2XX`
   - `E_RESPONSE_NO_IMAGE`
   - `E_TIMEOUT`

### 5.5 生成链路与回写

目标文件（新增/修改）：

1. `src/components/AIGeneratorPanel/AIGeneratorPanel.tsx`
2. `src/components/Canvas/useGlobalExports.ts`（复用导入能力，必要时补导入入口）
3. `src/stores/toast.ts`（仅复用，不改接口）

链路：

1. 用户点“生成”
2. 校验 prompt、provider、resolution 完整性
3. 计算 ratio（`Smart Ratio` 或实时计算策略，统一走同一函数）
4. `img2img` 时按 `selectionMode` 决定输入图来源（选区或整图）
5. 对输入图执行 `maxSize + quality + webp` 预处理（含自适应降载）
6. 调 `aiImageClient.generate()`（带 `mode/resolution/ratio/inputImage`）
7. 拿到图片后按 `selectionRegion` 或全画布导入新图层
8. 成功 toast + 失败 toast（含可读错误）

### 5.6 i18n 与可用性

目标文件（修改）：

1. `src/locales/en-US.json`
2. `src/locales/zh-CN.json`
3. `src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`

新增 key 建议：

1. `toolbar.aiGenerator`
2. `aiGenerator.title`
3. `aiGenerator.mode.text2img`
4. `aiGenerator.mode.img2img`
5. `aiGenerator.prompt`
6. `aiGenerator.preset.*`
7. `aiGenerator.provider.*`
8. `aiGenerator.resolution`
9. `aiGenerator.smartRatio`
10. `aiGenerator.selectionMode`
11. `aiGenerator.action.generate`
12. `aiGenerator.toast.*`

---

## 6. 分阶段任务与退出条件

### Phase 0：计划冻结与字段定义

任务：

1. 冻结 `AiGenerationSettings` 数据结构与默认 provider 模板。
2. 冻结选区策略（selectionMode 默认值与回退行为）。
3. 冻结分辨率与 Smart Ratio 计算口径。
4. 冻结 `img2imgExport.maxSize/quality` 默认值与阈值策略。
5. 冻结四类 provider 的 endpoint 与鉴权规则。

退出条件：

1. 文档评审通过。
2. 字段命名与迁移策略无歧义。

### Phase 1：入口与面板骨架

任务：

1. Toolbar 右上角接入 Banana 入口按钮。
2. `ai-generator-panel` 注册到 `panel store + PanelLayer`。
3. 面板完成静态 UI 和 i18n。

退出条件：

1. 按钮可打开/关闭 floating panel。
2. 浮动面板拖拽/折叠/关闭行为正常。
3. 中英文切换无 key 泄漏。

### Phase 2：Preset + Provider 管理

任务：

1. settings 持久化字段扩展与 merge 迁移。
2. Prompt Preset CRUD 完成。
3. Provider 实例 CRUD + 激活 + 连接测试完成（仅四类 kind）。
4. 分辨率、selectionMode、`img2imgExport.maxSize/quality` 的状态持久化完成。

退出条件：

1. 重启后配置可恢复。
2. 非法配置能被阻止并提示。
3. 分辨率、selectionMode、maxSize、quality 跨会话一致。

### Phase 3：文生图/图生图能力闭环

任务：

1. adapter/client 完成四类 provider 协议适配。
2. text2img 走通并可导图回画布。
3. img2img 走通并可导图回画布。
4. Smart Ratio 与选区导出/导入链路走通。
5. WebP 预处理与 payload 超限降载走通（含 PNG 回退）。

退出条件：

1. 四 provider 至少各完成一次 text2img 成功。
2. 至少两 provider 完成 img2img 成功（其余失败时提示可诊断）。
3. 选区模式下可稳定按 region 输入与回写。
4. 大图场景下请求成功率满足预期（无频繁 413/超时）。

### Phase 4：测试与回归

任务：

1. 单测补齐（settings、adapter、toolbar 入口、floating panel 关键交互）。
2. 关键集成测试（selection/resolution/ratio/`maxSize+quality`/生成流程 mock）。
3. 全量检查并记录手测。

退出条件：

1. 自动化用例通过。
2. 手工验收场景通过（见第 7 节）。

---

## 7. 验证计划

### 7.1 自动化验证（建议）

1. `pnpm -s typecheck`
2. `pnpm -s vitest run src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`
3. `pnpm -s vitest run src/stores/__tests__/settings.test.ts`
4. `pnpm -s vitest run src/stores/__tests__/panel.test.ts`
5. `pnpm -s vitest run src/components/AIGeneratorPanel/AIGeneratorPanel.test.tsx`（新增）
6. `pnpm -s vitest run src/ai/__tests__/aiImageClient.test.ts`（新增）
7. `pnpm -s vitest run src/utils/ai/__tests__/imgInputPreprocess.test.ts`（新增）

### 7.2 手工验证（逐步）

1. 打开应用，点击顶部工具栏右上角 Banana 按钮。
   预期：AI Floating Panel 打开，可拖拽/折叠/关闭，层级行为与其他浮动面板一致。

2. 在 Provider 管理中添加四类 provider（gemini/openrouter/yunwu/gptgod）并分别测试连接。
   预期：连接成功时有 success 提示，失败时显示可读错误信息。

3. 切到 `Text to Image`，依次选择 `1K/2K/4K` 并生成。
   预期：分辨率值被正确传递，生成结果可导入新图层。

4. 切到 `Image to Image`，开启 selectionMode 并创建选区后生成。
   预期：输入图按选区裁切；结果优先按选区 region 回写到新图层。

5. 保持 selectionMode 开启但取消选区后生成。
   预期：自动回退整画布输入并提示“未检测到选区，已回退整图”。

6. 点击 `Smart Ratio`，分别在“有选区/无选区”场景验证。
   预期：有选区时 ratio=选区宽高比，无选区时 ratio=画布宽高比。

7. 在 `img2img` 下把 `maxSize` 改为较小值（如 1024）与较大值（如 4096）分别生成。
   预期：输入图长边受 `maxSize` 控制；大图场景网络耗时明显受控。

8. 调低 `quality`（如 60）与默认值（80）对比生成。
   预期：低质量时 payload 更小、请求更快；功能保持可用。

9. 新增一个 prompt preset，重命名、保存更新、删除。重启应用后检查。
   预期：CRUD 行为正确，重启后持久化一致。

---

## 8. 风险与缓解

1. 风险：不同 provider 返回格式差异导致“成功但无图”。
   缓解：adapter 层单测覆盖典型成功/失败 payload，统一错误码回传 UI。

2. 风险：img2img 输入图过大导致超时或 413。
   缓解：固定 `maxSize` + WebP 压缩 + payload 超限自动降载。

3. 风险：选区坐标与导入回写坐标不一致。
   缓解：统一 `selectionRegion` 数据结构，导出与导入共享同一坐标系定义并加集成测试。

4. 风险：重复压缩导致细节损失。
   缓解：默认质量 80，并允许用户按场景调节 quality。

5. 风险：用户误配 baseUrl/path。
   缓解：provider kind 模板自动填默认 baseUrl；连接测试前本地校验 URL。

6. 风险：API Key 泄露到日志。
   缓解：严禁明文打印 key；错误日志统一脱敏。

---

## Task List

- [ ] T0: 冻结 `AiGenerationSettings` 模型（含 `selectionMode/resolution`）与默认 provider 模板
- [ ] T1: Toolbar 右上角 Banana 入口
- [ ] T2: 将 AI 面板接入 `FloatingPanel` 体系（`ai-generator-panel`）
- [ ] T3: AIGeneratorPanel 基础 UI（模式、prompt、preset、provider、resolution、smart ratio、selectionMode、maxSize、quality）
- [ ] T4: settings 持久化扩展（`aiGeneration`）与迁移兜底
- [ ] T5: Prompt Preset CRUD（含持久化）
- [ ] T6: Provider CRUD + 激活 + 连接测试（仅 4 类 kind）
- [ ] T7: 四类 provider adapter + aiImageClient（含 ratio/resolution 差异处理）
- [ ] T8: img2img 输入预处理（WebP + maxSize + quality + 超限降载 + PNG 回退）
- [ ] T9: text2img + img2img（选区输入/选区回写）闭环
- [ ] T10: i18n keys 补齐（en-US / zh-CN）
- [ ] T11: 单测/集成测试补齐并通过
- [ ] T12: 手工验收并更新 issue 记录

---

## Thought（思考与疑虑）

**当前置信度**: `0.86`（中高）

主要依据：

1. 浮动面板基础设施现成，AI 面板可低风险复用 `panel` 体系。
2. Provider 差异在 PSBananaUXP 已有可运行映射，迁移时可降低试错成本。
3. 本期范围收敛（text2img/img2img + 4 provider + 选区 + 固定分辨率），实现复杂度可控。

仍需关注的疑虑：

1. 个别 provider 在 Tauri WebView 的跨域行为可能与 UXP 不同。
2. 选区导入回写在高 DPI/缩放场景下可能出现 1px 级偏移，需要额外回归。
3. gptgod/openrouter 的图片返回格式可能存在模型差异，需要在 adapter 中做更稳健兜底解析。

总体判断：建议按此计划进入实现；若 Phase 3 出现跨域阻塞，再切换到 Rust 代理方案（不改 UI 与数据模型）。
