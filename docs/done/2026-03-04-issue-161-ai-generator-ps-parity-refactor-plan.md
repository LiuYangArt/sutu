# Issue #161 AI Generator PS 强一致重构计划（v2）

**日期**: 2026-03-04  
**状态**: Draft（待你批准后实施）  
**目标**: 结果正确性优先，允许大改，严格对齐 PS 插件行为  
**对齐基线**: `F:\CodeProjects\BananaTools\PSBananaUXP`

---

## 1. 直接结论

本次重构采用“**强一致方案**”，不再用“改动小但语义漂移”的折中策略。  
原则是：**宁可重构数据结构与解析层，也不保留会制造假成功/黑盒失败的垃圾 fallback。**

执行口径：

1. Provider 解析改为 **按 provider 严格解析**，移除跨 provider 猜测式提取。
2. Provider 配置模型改为 **固定四类 provider 的强类型配置**，不再走多实例抽象。
3. Generate UI 与交互按 PS 重新编排，`Prompt Preset` 与 `Smart Ratio` 全量对齐。
4. `Smart Ratio` 语义纠正为 **调整画布尺寸**；生成 `ratio` 仅自动计算，不给手工输入。
5. 错误处理改为 **fail-fast + 可读错误**，不做“兜底吞错”。

---

## 2. 强约束（必须满足）

1. 行为必须与 PS 插件一致，不以“改动大”为理由降级。
2. 不允许“跨 provider 通用猜测解析”继续作为主路径。
3. 不允许 UI 上保留与真实行为不一致的控件（例如可编辑 ratio）。
4. 功能失败必须可解释，不能只给泛化错误码。
5. 全流程提供可回归测试，尤其覆盖你提到的 GPTGod URL 返回场景。

---

## 3. PS 基线事实（作为判定标准）

1. `Prompt Preset` 结构：下拉 + `Add/Save/Rename/Del` 紧凑同区。  
   参考：`index.html` `#presetSelect/#btnAddPreset/#btnSavePreset/#btnRenamePreset/#btnDeletePreset`。
2. 初次加载 preset：只设置下拉选中，不自动覆盖 prompt。  
   参考：`main.js` preset 初始化段。
3. `Smart Ratio`：调用 `applySmartCanvasRatio()`，调整文档画布。  
   参考：`main.js` `handleSmartCanvasRatio()`，`ps_operations.js` 1430+。
4. 生成 ratio：  
   - 有选区 -> 取选区比例  
   - 无选区 -> 取画布比例  
   参考：`main.js` 689+ / 805+。
5. Provider 解析：  
   - GPTGod 支持 `choices[0].message.content` 的 Markdown URL/纯 URL  
   - OpenRouter 读 `choices[0].message.images[0].image_url.url`  
   - Gemini/Yunwu 读 `candidates[].content.parts[].inlineData`  
   参考：`image_generator.js` 1089+/1118+/1163+。

---

## 4. 当前问题（必须根除）

### 4.1 UI/UX 偏差

1. `Prompt Preset` 区布局与 PS 明显不一致，操作路径绕。
2. `Ratio` 输入框误导用户，以为可以手工控制最终生成比例。
3. `Smart Ratio` 现在是改 ratio 文本，不是改画布，语义错误。

### 4.2 解析层偏差

1. 当前通用提取器是“字段遍历 + 猜测”，容易误判。
2. GPTGod 与 OpenRouter 的关键返回分支未按 PS 精确处理。
3. 无图错误信息不够可读，难定位是 provider 响应问题还是 UI 操作问题。

### 4.3 配置层偏差

1. 多实例 provider 模型增加了大量无价值复杂度。
2. `Save` 语义不清，UI 行为和真实持久化不一致。

---

## 5. 重构策略（强一致，不保守）

### 5.1 配置模型重构（允许大改）

将 `aiGeneration.providers: AiProviderConfig[]` 重构为固定结构：

```ts
type ProviderKind = 'gemini' | 'openrouter' | 'yunwu' | 'gptgod';

interface AiProviderConfigV2 {
  apiKey: string;
  baseUrl: string;
  model: string;
}

interface AiGenerationSettingsV2 {
  activeProviderKind: ProviderKind;
  providerConfigs: Record<ProviderKind, AiProviderConfigV2>;
  presets: AiPromptPreset[];
  selectionMode: boolean;
  resolution: '1K' | '2K' | '4K';
  lastMode: 'text2img' | 'img2img';
  lastPrompt: string;
  img2imgExport: AiImg2ImgExportSettings;
}
```

明确删除以下概念（UI 与状态层都移除）：

1. provider `id`
2. provider `name`（用户可编辑）
3. provider `enabled`
4. Add/Delete Provider

### 5.2 解析层重构（去通用猜测，按 provider 严格解析）

`shared.ts` 不再承载“万能图片提取”，改为仅保留基础工具（data url、mime、http 下载）。

每个 adapter 独立严格解析：

1. `geminiAdapter`: 只接受 `candidates[].content.parts[].inlineData`
2. `yunwuAdapter`: 同 gemini 路径
3. `gptgodAdapter`: 仅按 PS 顺序解析  
   - `image`  
   - `images[0]`  
   - `choices[0].message.content` Markdown URL  
   - `choices[0].message.content` 纯 URL
4. `openrouterAdapter`: 仅解析 `choices[0].message.images[0].image_url.url`  
   - data URL -> 直接转  
   - http URL -> 下载

错误策略：

1. 路径不存在直接抛 `E_PROVIDER_RESPONSE_SHAPE`
2. 有文本响应则附带 server message
3. 不做跨 provider 字段猜测

### 5.3 Generate Tab 重排（按 PS）

布局顺序改为：

1. Prompt Presets
2. Prompt 输入
3. Resolution + Smart Ratio
4. Generate 按钮
5. Mode（Text to Image / Image to Image）

Preset 交互对齐：

1. 初次仅选中 preset，不自动写 prompt
2. change preset 才写 prompt
3. Add/Save/Rename/Del 行为与 PS 对齐

### 5.4 Smart Ratio 语义纠正（核心）

按钮仍叫 `Smart Ratio`，但实现改为：

1. 基于当前画布宽高匹配最近标准比例集合（对齐 PS `ASPECT_RATIOS`）
2. 只扩展画布，不缩小，不裁切
3. anchor = `center`
4. 走 `useDocumentStore.resizeCanvas(...)`，进入现有画布尺寸链路
5. 状态反馈：
   - 已是目标比例
   - 已调整（旧尺寸 -> 新尺寸）
   - 失败原因

### 5.5 生成 ratio 自动化（移除手工 ratio）

删除 Generate UI 中 ratio 输入框与相关状态（`lastRatio/ratioDraft`）。

生成时统一计算：

1. `selectionMode && hasSelection` -> 选区比例
2. 否则 -> 画布比例
3. 比例映射到 PS 标准比例集合最近项
4. 把该 ratio 传入 provider payload

### 5.6 Settings Tab 收敛（按 provider type）

Settings 只保留：

1. Provider 下拉（四类）
2. API Key / Base URL / Model
3. Save / Test Connection
4. Connection 状态区
5. Selection Mode + Export(maxSize/quality)

交互规则：

1. 切换 provider -> 加载该类型配置
2. Save -> 持久化该类型配置
3. Test -> 使用当前输入草稿值测试（不依赖 Save）

---

## 6. 迁移与兼容（一次性，明确可追踪）

### 6.1 迁移策略

从旧 `providers[]` 迁移到 `providerConfigs`：

1. 按 kind 分组挑选“主配置”：
   - 优先 `apiKey/baseUrl/model` 都非空
   - 其次任一字段非空
   - 再次取第一条
2. 缺失 kind 用模板默认值补齐
3. `activeProviderKind` 从旧 active 映射；失效则回退 `gemini`

### 6.2 迁移原则

1. 一次迁移完成，不长期保留双模型并行写入
2. 迁移失败直接回退默认并给出日志，不 silent fail
3. 不在运行时持续维护“新旧结构双向同步”

---

## 7. 拟改文件（大改范围）

### 7.1 计划修改

1. `src/types/ai.ts`
2. `src/stores/settings.ts`
3. `src/components/AIGeneratorPanel/AIGeneratorPanel.tsx`
4. `src/components/AIGeneratorPanel/AIGeneratorPanel.css`
5. `src/ai/providerAdapters/geminiAdapter.ts`
6. `src/ai/providerAdapters/yunwuAdapter.ts`
7. `src/ai/providerAdapters/gptgodAdapter.ts`
8. `src/ai/providerAdapters/openrouterAdapter.ts`
9. `src/ai/providerAdapters/shared.ts`
10. `src/ai/aiImageClient.ts`
11. `src/utils/ai/ratio.ts`
12. `src/locales/en-US.json`
13. `src/locales/zh-CN.json`
14. `src/ai/__tests__/aiImageClient.test.ts`
15. `src/components/AIGeneratorPanel/AIGeneratorPanel.test.tsx`
16. `src/stores/__tests__/settings.test.ts`

### 7.2 可能新增

1. `src/utils/ai/psAspectRatio.ts`
2. `src/utils/ai/smartCanvasRatio.ts`
3. `src/ai/providerAdapters/errors.ts`

---

## 8. 验收标准（必须全部通过）

### 8.1 Smart Ratio

1. 点击后实际触发画布尺寸变更（或明确提示已匹配）。
2. 结果无裁切，仅扩展。
3. 可撤销/重做链路正常。

### 8.2 自动 ratio

1. 有选区生成：ratio 来自选区。
2. 无选区生成：ratio 来自画布。
3. UI 无 ratio 手工输入入口。

### 8.3 Prompt Preset

1. 布局和操作顺序与 PS 对齐。
2. 首次加载不自动覆盖 prompt。
3. Add/Save/Rename/Del 行为一致，状态提示正确。

### 8.4 Provider 解析

1. GPTGod 返回 `choices.message.content = ![Image](url)` 能成功出图。
2. OpenRouter 返回 `message.images[0].image_url.url` 能成功出图。
3. 无图时报错包含 provider 原始 message（可读）。

### 8.5 Settings

1. 无 Add/Delete Provider 入口。
2. Save 与 Test 语义清晰且可验证。
3. 切 provider 不丢配置。

---

## 9. 测试与质量门禁

1. 单测：
   - 四类 provider 的成功解析与错误解析
   - 迁移逻辑（旧 providers[] -> 新结构）
   - Smart Ratio 尺寸计算逻辑
2. 组件测试：
   - Preset 交互
   - Settings 保存/测试流程
   - ratio 自动推导来源
3. 手测：
   - GPTGod/OpenRouter 各 1 次 text2img + 1 次 img2img
   - 选区/非选区各 1 次生成

---

## 10. 风险与回滚

### 10.1 主要风险

1. 配置模型重构会触及 settings 迁移，回归面较大。
2. 移除通用解析器后，隐藏依赖可能暴露。
3. Smart Ratio 改画布会影响用户文档状态（但这是正确语义）。

### 10.2 回滚策略

1. 保留迁移前配置快照（仅本地调试期）。
2. 以特性分支分步骤提交：
   - 数据模型
   - 解析层
   - UI/UX
   任何阶段可独立回滚。

---

## 11. Task List（实施顺序）

1. 重构 `ai` 配置模型与 settings 迁移。
2. 下线通用猜测提取器，改为 provider 严格解析。
3. 重排 Generate UI（Preset/Prompt/Resolution-SmartRatio/Generate/Mode）。
4. 删除 ratio 输入并接入自动 ratio 推导。
5. 将 Smart Ratio 接入画布尺寸调整链路。
6. 收敛 Settings provider 交互。
7. 补齐单测与组件测试，执行回归。

---

## 12. Thought（简要）

你要的是“正确结果”，不是“看起来能跑”。  
这份计划的核心就是把不确定行为和猜测逻辑清掉，改成可验证、可追踪、可回归的强一致实现。  
代价是改动更大，但这是把问题一次做对的唯一方式。

