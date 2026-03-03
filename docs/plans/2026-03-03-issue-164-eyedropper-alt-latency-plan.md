# Issue #164 吸色工具连续取色与 Alt 临时吸色延迟优化计划（v2）

**日期**: 2026-03-03  
**状态**: Draft v2（已针对可实现性与回归风险优化）  
**关联 Issue**: `#164`  
**目标分支**: `feat/164-alt`

## Implementation Plan

## 1. 直接结论

现有 v1 方案总体方向正确，**可以实现 Issue #164 的目标**，但要避免回归并稳定达成“延迟优化”，需要四个强制优化点：

1. 补齐吸色 pointer 会话语义（active pointer + capture + 结束清理），否则连续采样会出现状态漂移。
2. 采样执行采用“**rAF + single-flight + latest-only**”，避免异步采样并发导致旧结果覆盖新结果。
3. Alt 切换保持既有安全语义（`onBeforeSwitch` 先于 `setTool`），不在本 issue 引入高风险时序改写。
4. 将验收从“主观不卡顿”升级为“同机基线可量化对比 + 明确阈值”，避免“感觉优化了但不可复现”。

## 2. 与 Issue #164 目标对齐检查

### 2.1 目标 1：吸色工具拖拽连续取色

当前代码仅在 `pointerdown` 的 eyedropper 分支取色一次；`pointermove` 没有 eyedropper 连续采样逻辑。  
v2 通过在 `usePointerHandlers` 内补充吸色会话与 move 采样调度，可完整覆盖该目标。

### 2.2 目标 2：Alt 临时吸色复用同一连续逻辑

当前 Alt 已可切换工具，但连续采样未打通。  
v2 将 Alt 场景复用同一 pointer 会话/采样调度链路，松开 Alt 后恢复原工具，满足一致性要求。

### 2.3 目标 3：降低 Alt 首帧体感延迟

当前 `sampleGpuPixelColor` 每次采样都会先 `await syncAllPendingGpuLayersToCpu()`，是首帧延迟的高概率来源。  
v2 通过“有 pending 才同步 + 同步 single-flight + 采样层 single-flight”降低热路径抖动。

## 3. v1 需修正的风险点（Review Findings）

### 高风险

1. `useAltEyedropper` 热路径若改为“先切工具后补重操作”，可能回归 2026-02-02 已修复的 GPU 残留 dab 问题。  
   处理：保持 `onBeforeSwitch -> setTool('eyedropper')` 既有顺序，不改语义。

2. 仅写“rAF 节流”但未加 single-flight，会出现并发采样：慢采样晚返回覆盖新坐标颜色。  
   处理：采样 worker 必须“同一时刻仅一个 in-flight”，并用 session token 丢弃过期结果。

### 中风险

1. 验收标准偏主观，不利于评审闭环。  
   处理：加同机对比指标（见第 7 节）。

2. 缺少“按下状态与 pointerId 匹配”的显式约束，容易在 hover move 中误采样。  
   处理：采样触发前增加 `activePointerId + buttons/pressure` 双重 gating。

## 4. 推荐落地方案（优化后）

### 4.1 吸色会话（Pointer Session）

目标文件：`src/components/Canvas/usePointerHandlers.ts`

1. 新增 refs：
   - `eyedropperSessionRef`：`{ pointerId, token, active }`
   - `eyedropperLatestPointRef`：最新坐标
   - `eyedropperRafRef`：rAF id
   - `eyedropperSamplingInFlightRef`：是否有采样在执行
   - `eyedropperLastPixelRef`：上次采样像素（同像素去重）
2. `pointerdown + currentTool === 'eyedropper'`：
   - `beginPointerSession(pointerId, isTrusted)`
   - 立即采样一次（首帧反馈）
   - 标记会话 `active=true`，记录 token
3. `pointermove`：
   - 仅当 eyedropper 会话 active、pointerId 匹配、且存在接触（`buttons !== 0` 或 `pressure > 0`）才进入采样调度
   - 保存 latest point；通过 rAF 驱动 `sampleLatestEyedropperPoint()`
4. `pointerup/pointercancel/blur/tool change`：
   - 结束会话、清理 rAF、失效 token、清空 latest point

### 4.2 采样调度（Latency & Correctness）

目标文件：`src/components/Canvas/usePointerHandlers.ts`

1. `sampleLatestEyedropperPoint` 使用 single-flight：
   - 若已有 in-flight，则只更新 latest point，不再启动新采样
   - 当前采样完成后检查 latest point 是否变化；有变化则补一轮
2. 同像素去重：
   - `Math.floor(x/y)` 后与 `eyedropperLastPixelRef` 比较，相同则跳过
3. 过期结果防护：
   - 采样前捕获 `token`，采样后若 token 变化（会话已结束或重建）则丢弃结果
4. 不新增状态模型：
   - 颜色更新继续复用 `setBrushColor`（store 内已有同色短路）

### 4.3 GPU 采样快路径（no-readback 一致性前提下）

目标文件：`src/components/Canvas/index.tsx`

1. `sampleGpuPixelColor` 增加 pending 快路径：
   - `pendingGpuCpuSyncTilesRef.current.size === 0` 时，不调用 `syncAllPendingGpuLayersToCpu`
2. GPU->CPU 同步 single-flight：
   - 新增 `syncPendingGpuCpuPromiseRef`
   - 若已有同步进行中，复用同一个 Promise，避免并发重复同步
3. 保持一致性原则：
   - 仅在“确有 pending tiles”时执行同步，仍保证采样对齐可见结果

### 4.4 Alt 临时吸色路径（回归优先）

目标文件：`src/components/Canvas/useAltEyedropper.ts`（可选小改）  
默认策略：不改语义

1. 维持既有顺序：`onBeforeSwitch?.()` -> 记录 previous tool -> `setTool('eyedropper')`
2. 不在 keydown 中新增 readback/sync/重计算逻辑
3. 延迟优化主要落在“首次采样”路径，不落在“切换工具”路径

## 5. 实施分期与退出条件

### Phase 0：基线采集（必须）

1. 临时埋点：
   - `alt_keydown_ts`
   - `first_color_update_ts`
   - `sample_gpu_sync_duration_ms`
2. 输出同机 baseline（至少 30 次 Alt 取色样本）

退出条件：
1. 有可复现基线数据，且可区分首帧延迟构成。

### Phase 1：连续取色功能闭环（必须）

1. 完成 4.1 会话逻辑与 4.2 调度框架。
2. 鼠标 + 数位笔拖拽连续更新颜色。

退出条件：
1. 连续取色行为与 Issue 描述一致。
2. 非接触 hover move 不触发采样。

### Phase 2：采样性能优化（必须）

1. 完成 4.3 pending 快路径与 single-flight 同步。
2. 在 no-readback 场景验证颜色一致性。

退出条件：
1. 首帧采样耗时相较 baseline 有稳定改善。
2. 不引入颜色错误或闪烁回归。

### Phase 3：测试补齐（必须）

目标文件：
1. `src/components/Canvas/__tests__/usePointerHandlers.test.ts`
2. `src/components/Canvas/__tests__/useAltEyedropper.test.ts`

新增测试点：
1. eyedropper `pointerdown + move` 连续更新。
2. pointerId 不匹配时不采样。
3. 未按下（hover）不采样。
4. 同像素重复 move 不重复采样。
5. 采样 in-flight 时新坐标不丢失（latest-only）。
6. Alt 切换/恢复不回归，`onBeforeSwitch` 调用顺序保持不变。

退出条件：
1. 新增测试全绿。
2. 既有 Canvas 相关测试无回归。

### Phase 4：回归与验收（必须）

1. 执行：
   - `pnpm -s vitest src/components/Canvas/__tests__/usePointerHandlers.test.ts`
   - `pnpm -s vitest src/components/Canvas/__tests__/useAltEyedropper.test.ts`
   - `pnpm check:all`
2. 人工验收见第 8 节。

退出条件：
1. 自动化与人工验收均通过。

## 6. 非目标（本 Issue 不做）

1. 不新增 GPU 单像素 readback API。
2. 不改 Unified Ingress Router + Gate 入口不变量。
3. 不新建独立取色子系统。
4. 不改 Alt 工具切换核心语义（避免历史回归）。

## 7. 验收指标（量化）

同一台机器、同一画布场景，对比 Phase 0 基线：

1. 功能正确性：
   - 连续拖拽时颜色持续更新，且与可见合成结果一致。
2. 延迟指标：
   - `Alt keydown -> 首次颜色更新` 的 `p95` 明显下降；
   - 若机器负载稳定，目标 `p95 <= 40ms`；若达不到，至少较基线改善 `>= 25%`。
3. 稳定性指标：
   - 连续拖拽 10 秒无明显卡顿尖峰；
   - 无“旧采样覆盖新采样”现象；
   - 不出现 Alt 切换导致的残留 dab 回归。

## 8. 人工验收步骤（逐步）

### 场景 A：吸色工具连续取色

1. 打开多色块或渐变画布。
2. 切换吸色工具（`I`）。
3. 按住左键（或笔尖接触）拖拽 3-5 秒。
4. 预期：
   - 前景色/色盘持续更新；
   - 非接触移动时不更新；
   - 无明显卡顿。

### 场景 B：Alt 临时吸色（画笔进入）

1. 切回画笔，先画一笔。
2. 按住 `Alt`，在画布按下并拖拽取色。
3. 松开 `Alt` 后继续绘制。
4. 预期：
   - Alt 按下后进入吸色；
   - 拖拽连续更新；
   - 松开恢复画笔，且无工具错乱。

### 场景 C：no-readback 一致性

1. 开启 no-readback，先快速绘制多笔（制造 pending tiles）。
2. 立即执行 Alt 吸色拖拽。
3. 预期：
   - 取色结果与当前可见画面一致；
   - 首帧无明显迟滞尖峰。

### 场景 D：历史回归保护（Alt 残留 dab）

1. 使用 GPU 画笔持续绘制。
2. 笔触过程中按 Alt 切换吸色，再松开继续画。
3. 预期：
   - 切换点不出现额外短小 dab；
   - 笔触状态机不紊乱。

## 9. Task List

- [ ] P0 基线埋点与数据记录（含 p95）
- [ ] P1 `usePointerHandlers` 吸色会话 + 连续采样
- [ ] P2 `sampleGpuPixelColor` 快路径 + GPU 同步 single-flight
- [ ] P3 单测补齐（含异步竞争与 Alt 顺序）
- [ ] P4 自动化回归 + 人工验收 + 基线对比报告

## 10. Thought（思考与疑虑）

**当前置信度**: `0.89`（高）

主要疑虑：
1. 不同硬件下 pending tiles 规模差异较大，`p95<=40ms` 可能需要按机型做弹性判定。
2. 若后续发现瓶颈在 CPU 合成 `getImageData`，则需开启后续专项（GPU 单像素直采 API），不应在本 issue 膨胀范围。

当前策略是先用最小改动实现目标与稳定性，再用基线数据决定是否升级到专项优化。
