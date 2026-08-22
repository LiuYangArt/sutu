# Texture Lasso 限制在套索内方案

> 日期：2026-08-22
>
> 状态：已实现
>
> 范围：仅为 Texture Lasso 增加一个可选裁剪模式；默认 HeavyPaint 一致行为保持不变。

## 1. 目标

Texture Lasso 当前按 HeavyPaint 的 `accumulate=true` 语义工作：拖动过程中，每次使用当时的闭合轮廓重绘完整纹理网格，并持续叠加到同一笔画缓冲。对于 8 字型等有穿插的路径，早期临时闭合轮廓留下的内容不会被后续轮廓撤销，因此最终可能出现在最终套索区域之外。

本方案新增一个默认关闭的“限制在套索内”开关：

- 关闭：完全保持当前 HeavyPaint 一致效果。
- 开启：保留当前纹理生成、随机演进和累积效果，但实时预览与最终提交只显示最终套索轮廓内的内容。
- 当前套索轮廓仍采用现有 `NONZERO` 填充规则；本需求不改变自交区域的几何解释。

## 2. 非目标

- 不修改现有 Texture Lasso 的纹理、颜色、随机量、UV、剖分和累积算法。
- 不重新评估或验证现有实现是否符合 HeavyPaint。
- 不增加 `EVEN_ODD`、拆环或其他自交填充模式。
- 不为 bow-tie、重复绕行等额外路径建立产品行为。
- 不复用或改写普通 Selection，不让 Texture Lasso 创建选区。
- 不增加 CPU 动态 mask、GPU→CPU readback 或抬笔后的补救式擦除。
- 不保留新旧实现兼容层，也不提供失败后的静默回退。

## 3. 核心决策

### 3.1 保留原始累积，显示与提交时裁剪

不直接清除累积缓冲中的套索外像素。Texture Lasso 继续生成一份未裁剪的原始累积结果；新模式额外维护当前套索轮廓蒙版，并生成一份可展示、可提交的裁剪结果：

```text
Pointer 路径
  ├─ 现有 NONZERO 剖分 ──> 原始 Texture Lasso 累积纹理（行为不变）
  └─ 同一份当前网格 ─────> 当前套索蒙版（每次更新时替换）
                                  │
原始累积纹理 × 当前套索蒙版 ─────┘
              │
              ├─> 实时 GPU 预览
              └─> 最终 GPU 提交与历史记录
```

这样可以在轮廓继续变化时恢复先前被排除、后来又进入最终套索的内容，也不会破坏原始累积数据。

### 3.2 使用 Texture Lasso 专属 GPU 蒙版

蒙版属于当前 Texture Lasso 会话，不使用全局 Selection mask。两者语义不同：

- 全局 Selection 约束整个绘画操作。
- Texture Lasso 蒙版仅表示本次手势的当前闭合轮廓。

若画布本身已有 Selection，最终约束自然是“现有 Selection × Texture Lasso 套索蒙版”：Texture Lasso 先生成已裁剪的 scratch 纹理，现有图层提交链路再继续应用全局 Selection。

### 3.3 不改通用图层合成协议

优先在 `GPUStrokeAccumulator` 的 Texture Lasso 扩展内完成裁剪：

1. 原始颜色继续累积在 `pingPongBuffer.source`。
2. 专属 `r8unorm` 蒙版纹理保存当前套索覆盖率。
3. 裁剪合成 pass 将 `source × mask` 写入现有可展示纹理。
4. 开关开启且本次蒙版有效时，`getPresentableTexture()` / `getScratchTexture()` 返回裁剪结果；否则仍返回原始 `source`。

这样 `GpuCanvasRenderer` 的预览、提交、历史和图层存储不需要理解 Texture Lasso 专属模式，普通笔刷和默认 Texture Lasso 路径也不会被侵入。

## 4. 状态与 UI

新增持久化布尔设置：

```text
textureLassoConstrainToLasso: boolean = false
```

- 设置归属 `general`，与现有 Texture Lasso 参数一致。
- 点击工具栏开关只影响下一笔；起笔时将值锁存到当前会话，绘制中途修改不改变正在进行的笔画。
- `false` 时不创建或更新裁剪蒙版资源，确保默认路径没有额外 pass。

工具栏在纹理选择器后增加按钮式 toggle：

- 中文：`限制在套索内`
- 英文：`Constrain to Lasso`
- 使用 `lucide-react` 图标、现有 `tool-option-btn` 样式、`active` 状态和 `aria-pressed`。
- tooltip 说明：开启后，纹理仅保留在本次套索轮廓内。

## 5. GPU 实现

### 5.1 资源所有权

由 `LassoStrokeAccumulatorExtension` 持有并随画布尺寸维护：

- 一张 `r8unorm` 套索蒙版纹理，支持 `RENDER_ATTACHMENT | TEXTURE_BINDING`。
- 一个纯白蒙版管线：使用现有套索三角网格，将当前覆盖区域写为 1。
- 一个裁剪合成管线：采样原始累积纹理和蒙版，将预乘颜色与 alpha 同时乘蒙版覆盖率，写入 presentable texture。
- 上一帧蒙版范围，用于清理旧轮廓残留。

资源只在首次开启该模式时惰性创建；resize、destroy、abort 和下一次 begin 时必须清理或重建。

### 5.2 每次路径更新

`renderLassoTextureToAccumulator` 继续只做一次剖分，并把同一个 `mesh` 同时交给颜色与蒙版流程：

1. 按现有逻辑把纹理网格 alpha-over 到原始累积纹理。
2. 计算 `上一帧蒙版范围 ∪ 当前网格范围`。
3. 在联合范围内将旧蒙版清零，再以当前 mesh 写入新蒙版；不得让蒙版自身 accumulate。
4. 在联合范围内清理旧裁剪结果，并将 `原始累积纹理 × 新蒙版` 写入 presentable texture。
5. dirty rect 和预览更新范围使用该联合范围，确保轮廓缩小时旧像素立即消失。

蒙版边缘由 MSAA 或等价的解析方式生成抗锯齿覆盖率，避免硬边锯齿；不使用 CPU Canvas 栅格化。

### 5.3 最终提交

抬笔时现有会话已保证最新路径完成最后一次 render，并等待 GPU 工作结束。提交仍走：

```text
prepareStrokeEndGpu
  -> getScratchTexture（开启时返回已裁剪结果）
  -> GpuStrokeCommitCoordinator.commit
  -> 图层 tile + history
```

不增加抬笔后二次 mask 构建，也不修改历史记录粒度；整笔仍是一次撤销。

### 5.4 取消与失败

- pointer cancel、工具切换、图层失效或 GPU 错误继续走现有 Texture Lasso abort/discard 状态机。
- abort 必须清除裁剪模式活动标记和旧蒙版范围，防止下一笔读取残留。
- 蒙版或裁剪管线创建、提交失败时终止本笔并显示现有不可用提示；不得回退成未裁剪结果提交。
- 默认模式不依赖这些新资源，即使裁剪资源初始化失败也不影响默认模式的后续笔画。

## 6. 涉及文件

### 6.1 设置与 UI

- `src/stores/settings/schema.ts`：新增设置字段与 setter 类型。
- `src/stores/settings/defaults.ts`：默认 `false`。
- `src/stores/settings/normalizers.ts`：严格归一化布尔值。
- `src/stores/settings.ts`：新增 setter 并持久化。
- `src/components/Toolbar/TextureLassoToolbar.tsx`：新增 toggle。
- `src/locales/en-US.json`、`src/locales/zh-CN.json`：新增名称与说明。
- `src/components/Toolbar/__tests__/TextureLassoToolbar.test.tsx`、`src/stores/__tests__/settings.test.ts`：设置与交互测试。

### 6.2 会话与 GPU

- `src/components/Canvas/canvasRuntime/useCanvasStoreViewportRuntime.ts`：向 Canvas 暴露设置。
- `src/components/Canvas/index.tsx`：起笔锁存设置并传给渲染参数。
- `src/gpu/lassoStroke/LassoTextureStrokePipeline.ts`：扩展渲染设置，但不改变现有颜色 shader 语义。
- `src/gpu/lassoStroke/renderLassoTextureToAccumulator.ts`：一次剖分后调度原始累积与可选裁剪。
- `src/gpu/lassoStroke/lassoStrokeAccumulatorExtension.ts`：拥有蒙版、裁剪资源与会话状态。
- 建议新增 `src/gpu/lassoStroke/LassoTextureClipPipeline.ts`：封装蒙版写入和裁剪合成，避免继续扩大现有颜色管线职责。
- `src/gpu/GPUStrokeAccumulator.ts` 与对应生命周期模块：只增加 presentable texture 选择、resize/clear/destroy 接线。
- 对应 GPU 单元测试与生命周期测试。

如实施中发现必须修改通用 `GpuCanvasRenderer` 或 `tileComposite.wgsl`，应先暂停并重新审查方案；当前设计不需要该扩散。

## 7. 实施顺序

1. 增加持久化设置、双语文案和工具栏 toggle，默认关闭。
2. 将开关值纳入 Texture Lasso 起笔锁存和渲染设置。
3. 实现独立蒙版与裁剪管线，并接入扩展的 resize/clear/destroy。
4. 让 Texture Lasso 在开启模式下返回裁剪后的 presentable scratch。
5. 补充最小自动化测试。
6. 在内置浏览器运行本地页面，完成 8 字路径的实时预览和最终提交验证。

## 8. 验证标准

只验证本需求直接要求的行为，不重新建立现有 HeavyPaint 几何基线。

### 8.1 自动化

- 设置默认关闭，保存与重新加载后值正确。
- 工具栏点击后 `aria-pressed`、活动样式和设置同步。
- 起笔锁存：绘制中途切换开关不改变当前笔，只影响下一笔。
- 默认关闭时仍选择原始累积纹理，不创建、不运行蒙版或裁剪 pass。
- 开启时蒙版每次替换当前轮廓，轮廓缩小后旧范围被清除。
- 开启时提交使用裁剪结果；取消后下一笔没有残留。

### 8.2 视觉与交互

使用用户所示的 8 字穿插路径检查：

- 关闭开关：效果与当前版本一致。
- 开启开关：拖动中的实时预览和抬笔后的最终图层均不出现最终套索轮廓外残留。
- 两种模式仍保持相同的纹理、颜色变化、累积密度和一次撤销语义。

### 8.3 命令

代码完成后只运行所需的最高验证层级：

```powershell
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

UI 视觉验证使用 Codex 内置浏览器；结束后关闭本轮启动的开发服务，不残留后台进程。验证失败时修复真实原因，不增加兼容层或静默 fallback。

## 9. 完成标准

- 默认关闭且当前 HeavyPaint 一致效果不变。
- 开启后，8 字穿插路径的实时预览和最终提交都被限制在当前最终套索轮廓内。
- 普通 Selection、普通 Lasso、其他笔刷、图层提交和撤销链路没有行为变化。
- 自动化验证与内置浏览器视觉验证通过。
- 无 GPU→CPU 实时 readback、无后台残留进程、无额外兼容路径。

## 10. 开放问题

暂无阻断性开放问题。实施中若现有 presentable texture 无法安全复用，优先在 Texture Lasso 扩展内新增专属 RGBA 裁剪输出纹理；不得因此把专属裁剪语义扩散到通用图层合成协议。
