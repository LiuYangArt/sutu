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
2. 在画布上画目标笔触（可单笔，也可连续多笔）。
3. 点击 `Stop & Save Spline Lab Case`。

当前行为说明（已实现）：

1. `Stop & Save ...` 会先尝试停止当前录制。
2. 如果当前不在录制，会回退到 `last capture` 再保存。
3. 如果没有可用 capture，会提示 `No capture data to save`。
4. 一次录制中的多笔会全部写入同一个 artifact（`strokes[]`）。
5. 为兼容旧链路，仍保留 `selectedStroke/fit/diagnostics`，其语义是“最长笔”。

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
5. `summary`: capture 级汇总指标（多笔整体结果）。
6. `strokes[]`: 每一笔的独立分析结果（`points/fit/pressure/sampled/diagnostics`）。
7. `selectedStroke`: 兼容字段，默认是最长笔。
8. `fit`: 兼容字段，对应 `selectedStroke`。
9. `pressureCurve`: 兼容字段，对应 `selectedStroke`。
10. `sampledPreviewPoints`: 兼容字段，对应 `selectedStroke`。
11. `analysisSampledPoints`: 兼容字段，对应 `selectedStroke`。
12. `diagnostics`: 兼容字段，对应 `selectedStroke`，并带 capture 汇总字段。

选笔规则（重要）：

1. 一个 capture 里可能有多段笔划。
2. 当前默认选“路径长度最长”的那一段作为 `selectedStroke`（兼容用途）。
3. 新分析口径优先看 `strokes[]`，不要只看 `selectedStroke`。

---

## 5. 诊断指标定义（`diagnostics`）

### 5.1 capture 汇总字段

1. `captureSampleCount`: capture 总采样点数。
2. `strokeCountInCapture`: capture 中识别到的笔划段数量。
3. `analyzedStrokeCount`: 成功拟合并输出到 `strokes[]` 的笔划数量。
4. `totalCollapsedHandleNonEndpointCount`: 所有笔划中“非端点塌缩 handle 点”总数。
5. `worstStrokeIndex`: 最大偏差笔划索引（按 `maxDistancePx`）。
6. `worstMaxDistancePx`: 最差笔划的最大偏差。
7. `meanRmsDistancePx`: 所有笔划 `rmsDistancePx` 的均值。

### 5.2 selected 兼容字段（最长笔）

1. `selectedStrokeSampleCount`: 被选中笔划的采样点数。
2. `selectedStrokePathLengthPx`: 被选中笔划路径长度（像素）。
3. `anchorCount`: 锚点总数。
4. `endpointCount`: endpoint 角色点数。
5. `turnCount`: turn 角色点数。
6. `supportCount`: support 角色点数。
7. `collapsedHandleAnchorCount`: `handleIn/handleOut` 都几乎贴在 anchor 上的点数。
8. `collapsedHandleNonEndpointCount`: 非 endpoint 的 collapsed 点数。
9. `collapsedHandleAnchorIds`: collapsed 点 id 列表。
10. `maxDistancePx`: 最大偏差。
11. `meanDistancePx`: 平均偏差。
12. `rmsDistancePx`: 均方根偏差（更稳健）。

### 5.3 每笔独立字段（`strokes[i].diagnostics`）

1. `strokeIndex/pointerId/strokeSampleCount/strokePathLengthPx`
2. `anchorCount/endpointCount/turnCount/supportCount`
3. `collapsedHandleAnchorCount/collapsedHandleNonEndpointCount/collapsedHandleAnchorIds`
4. `maxDistancePx/meanDistancePx/rmsDistancePx`

---

## 6. 分析口径（团队统一）

每次批量回归至少看这 6 个字段：

1. `strokeCountInCapture`
2. `analyzedStrokeCount`
3. `totalCollapsedHandleNonEndpointCount`
4. `worstStrokeIndex`
5. `worstMaxDistancePx`
6. `meanRmsDistancePx`

逐笔分析时，读取 `strokes[i].diagnostics`：

1. `anchorCount`
2. `collapsedHandleNonEndpointCount`
3. `maxDistancePx`
4. `rmsDistancePx`

快速判断建议：

1. `totalCollapsedHandleNonEndpointCount > 0`：
   - 说明出现了“中段无 handle 点”，优先排查锚点角色分配/handle 构造。
2. 某笔 `anchorCount` 明显过高：
   - 说明“少而正确”退化，优先排查选点策略（是否被噪声点触发）。
3. 某笔 `maxDistancePx` 和 `rmsDistancePx` 同时偏高：
   - 说明不是局部异常，而是整体骨架偏离。
4. `strokeCountInCapture !== analyzedStrokeCount`：
   - 说明有笔划未成功拟合，优先查看该笔原始采样是否过短或异常。

---

## 7. 常见误区与规避

1. 误区：没录制直接点保存，结果分析的是旧笔触。
   - 规避：每次都先 `Start Recording` 再保存。
2. 误区：一次录太久，capture 里混入多段笔划后不好对照。
   - 规避：批量回归可以多笔同录；单笔精修建议单次单笔。
3. 误区：只看画面主观感受，不看结构指标。
   - 规避：每次同步记录汇总 + 逐笔指标。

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
2. `strokeCountInCapture` / `analyzedStrokeCount`
3. `totalCollapsedHandleNonEndpointCount`
4. `worstStrokeIndex` / `worstMaxDistancePx`
5. 每个目标笔划的 `anchorCount / collapsedHandleNonEndpointCount / maxDistancePx / rmsDistancePx`
6. 人类主观描述（例如“第 2 笔上弧丢了 2 个转折”“第 4 笔长弧点数过多”）

这样可以把“主观观感”与“结构指标”绑定，减少误判和反复沟通成本。
