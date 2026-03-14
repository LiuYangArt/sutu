# Spline Lab Debug 工作流（长期复用）

## 1. 目的

这份文档用于固定 `Last Stroke -> Spline` 调试链路，避免后续还要重新读代码推断：

1. Debug Panel 里怎么操作。
2. Spline Lab JSON 存到哪里、结构是什么。
3. 如何基于 JSON 做一致的分析与回归判断。

---

## 2. 入口与操作

UI 入口：

1. 打开 `Debug Panel`。
2. 切到 `GPU Tests` tab。
3. 使用这一组按钮：
   - `Start Recording`
   - `Stop & Save Fixed Case`
   - `Stop & Save Spline Lab Case`

推荐操作顺序（最稳定）：

1. 点击 `Start Recording`。
2. 在画布上画一笔（建议一次只画目标笔触）。
3. 点击 `Stop & Save Spline Lab Case`。

当前行为说明（已实现）：

1. `Stop & Save ...` 会先尝试停止当前录制。
2. 如果当前不在录制，会回退到 `last capture` 再保存。
3. 如果没有可用 capture，会提示 `No capture data to save`。

---

## 3. 存储位置与命名

## 3.1 Fixed Capture（原始采样）

- 文件名：`debug-stroke-capture.json`
- 逻辑路径：`AppConfig/debug-data/debug-stroke-capture.json`
- Web fallback：`localStorage:sutu.debug-data.debug-stroke-capture`

## 3.2 Spline Lab Artifact（核心）

- 最新文件：`latest.json`
- 逻辑路径：`AppConfig/debug-data/spline-lab/latest.json`
- 历史文件（Tauri）：`AppConfig/debug-data/spline-lab/case-<timestamp>.json`
- Web fallback：`localStorage:sutu.debug-data.spline-lab.latest`

在 Windows 本地通常可映射到（按当前包名）：

- `C:\Users\<用户名>\AppData\Roaming\com.sutu\debug-data\spline-lab\latest.json`

---

## 4. Spline Lab JSON 数据结构

顶层关键字段（`version = 1`）：

1. `createdAt`: artifact 创建时间（ISO）。
2. `algorithm`:
   - `fit`: 当前固定为 `fitStrokeToCubicSpline`
   - `closeThresholdPx`
   - `previewMaxSamples`
   - `analysisMaxSamples`
3. `capture`: 原始 `StrokeCaptureData`（完整保留）。
4. `brushSnapshot`: 用于复现实验的最小画笔快照。
5. `selectedStroke`: 本次分析选中的笔划（见下方“选笔规则”）。
6. `fit`: spline 拟合结果（anchors/path/autoClosed 等）。
7. `pressureCurve`: 压感曲线采样。
8. `sampledPreviewPoints`: 按当前笔刷 spacing 生成的预览点。
9. `analysisSampledPoints`: 用统一分析采样参数生成的点（用于误差评估）。
10. `diagnostics`: 诊断指标（详见下一节）。

选笔规则（重要）：

1. 一个 capture 里可能有多段笔划。
2. 当前默认选“路径长度最长”的那一段作为 `selectedStroke`。
3. 如果你误画了多笔，算法可能分析的不是你想看的那一笔。

---

## 5. 诊断指标定义（`diagnostics`）

输入规模相关：

1. `captureSampleCount`: capture 总采样点数。
2. `strokeCountInCapture`: capture 中识别到的笔划段数量。
3. `selectedStrokeSampleCount`: 被选中笔划的采样点数。
4. `selectedStrokePathLengthPx`: 被选中笔划路径长度（像素）。

spline 结构相关：

1. `anchorCount`: 锚点总数。
2. `endpointCount`: endpoint 角色点数。
3. `turnCount`: turn 角色点数。
4. `supportCount`: support 角色点数。

handle 质量相关：

1. `collapsedHandleAnchorCount`: `handleIn/handleOut` 都几乎贴在 anchor 上的点数。
2. `collapsedHandleNonEndpointCount`: 非 endpoint 的 collapsed 点数（重点看这个）。
3. `collapsedHandleAnchorIds`: collapsed 点 id 列表。

骨架贴合误差：

1. `maxDistancePx`: 原笔触到 spline 分析采样点的最大偏差。
2. `meanDistancePx`: 平均偏差。
3. `rmsDistancePx`: 均方根偏差（更稳健）。

---

## 6. 分析口径（团队统一）

每次分析至少看这 6 个字段：

1. `strokeCountInCapture`
2. `selectedStrokeSampleCount`
3. `anchorCount`
4. `collapsedHandleNonEndpointCount`
5. `maxDistancePx`
6. `rmsDistancePx`

快速判断建议：

1. `collapsedHandleNonEndpointCount > 0`：
   - 说明出现了“中段无 handle 点”，优先排查锚点角色分配/handle 构造。
2. `anchorCount` 明显过高：
   - 说明“少而正确”退化，优先排查选点策略（是否被距离规则/噪声点触发）。
3. `maxDistancePx` 和 `rmsDistancePx` 同时偏高：
   - 说明不是局部异常，而是整体骨架偏离。
4. `strokeCountInCapture > 1`：
   - 先确认是否误录了多笔，必要时重录（一次只画一笔）。

---

## 7. 常见误区与规避

1. 误区：没录制直接点保存，结果分析的是旧笔触。
   - 规避：每次都先 `Start Recording`，并且只画目标笔触。
2. 误区：一次录太久，capture 里混入多段笔划。
   - 规避：单次录制单笔，做完立刻保存。
3. 误区：只看画面主观感受，不看结构指标。
   - 规避：每次都同步记录 6 个核心字段。

---

## 8. 与代码的对应关系

关键实现文件：

1. `src/components/Canvas/splineStroke/splineLabArtifact.ts`
2. `src/components/Canvas/strokeCaptureDebugPersistence.ts`
3. `src/components/Canvas/useGlobalExports.ts`
4. `src/components/DebugPanel/hooks/useDebugPanelFeatureController.ts`
5. `src/components/DebugPanel/sections/DebugPanelSections.tsx`

全局调试 API：

1. `window.__splineLabSaveCase(capture?)`
2. `window.__splineLabLoadLatest()`

---

## 9. 建议的反馈模板（给 AI/PR/复盘）

每次给分析输入时，建议附：

1. `latest.json` 路径
2. `selectedStrokeSampleCount`
3. `anchorCount`
4. `collapsedHandleNonEndpointCount`
5. `maxDistancePx`
6. `rmsDistancePx`
7. 人类主观描述（例如“上弧丢了 2 个转折”“长弧点数过多”）

这样可以把“主观观感”与“结构指标”绑定，减少误判和反复沟通成本。
