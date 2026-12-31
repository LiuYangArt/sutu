# 2026-03-09 Issue 210 Web Autosave Performance And Draft Regression Chain

## 背景

- 时间：2026-03-09
- 关联问题：#210
- 场景：Web 端启用浏览器草稿自动保存后，连续绘制时出现明显卡顿；随后在修复过程中又暴露出“刷新后部分内容未恢复”和“画一笔立刻消失”的回归链。

## 影响

1. Web 端连续绘制被自动保存打断，主线程卡顿明显，直接影响基础绘画体验。
2. 浏览器草稿刷新恢复不完整，用户会看到最近一部分笔画丢失。
3. 修复缓存失效逻辑时一度引入更严重回归：笔画提交后立即从画布上消失，导致 Web 端几乎不可用。
4. 设置页仍显示桌面端自动保存参数，Web 用户容易误以为该参数对浏览器草稿也生效。

## 根因拆解

### 1. 性能瓶颈判断偏差：真正卡点是主线程 PNG 编码，不是 IndexedDB

- 初看现象容易把问题归因为“Web 草稿写库太重”。
- 实际 profiling 和链路复查后发现，主要耗时集中在保存前的 raster layer PNG 编码。
- 当编码发生在主线程时，笔画结束后的保存工作会和绘制竞争主线程时间片，造成明显卡顿。

### 2. 草稿快照的 raster bytes 复用条件过于乐观

- Web 草稿保存为了减少重复导出，引入了按 layer bitmap revision 复用 PNG bytes 的缓存。
- 但在实际链路里，`flush` 强制保存和普通 idle 保存的语义不同：
  - `flush` 需要尽可能拿到“此刻最新”的 layer bytes；
  - 普通 idle save 才适合优先复用缓存。
- 仅依赖 layer revision 判断“内容一定最新”是不够的，导致刷新后恢复到旧 bytes。

### 3. 修复缓存失效时误碰了 GPU 显示链路状态

- 为了让草稿保存重新导出最新 layer bytes，一度把缓存失效逻辑和 GPU layer revision 绑定在一起。
- 这破坏了显示链路对 active scratch / committed content 的既有约束，导致笔画提交后立刻看不到，表现为“画一笔就消失”。
- 问题本质是把“导出缓存是否可复用”和“GPU 当前显示状态是否有效”混成了一个状态源。

### 4. 设置表达没有和运行时能力对齐

- `Desktop: save the current document every N minutes` 是桌面端文档自动保存参数。
- Web 端真正生效的是浏览器草稿自动保存开关和保存间隔。
- 两者同时展示会让用户把桌面参数误解为 Web 端生效项。

## 修复动作

1. 重构 Web 草稿保存调度

- 引入后台保存队列 `src/stores/webDraftSaveQueue.ts`。
- 普通自动保存走 background 调度；`flush` 走 immediate 调度。
- 通过队列合并连续请求，避免在高频笔画后重复启动保存。

2. 将 PNG 编码移出主线程

- 新增 `src/utils/pngEncode.ts` 和 `src/workers/pngEncode.worker.ts`。
- 优先走 Worker 内编码，降低笔画结束时主线程阻塞。
- 保留已有 fallback 路径，但主链路不再依赖主线程同步编码。

3. 修正草稿快照的 raster layer bytes 刷新策略

- `flush` 强制保存时，不再盲目复用旧缓存，而是重新导出 raster layer bytes。
- 普通笔画提交后，仅失效 Web draft export cache，对应 layer 下次保存会重新导出。
- 缓存失效只作用于 Web 草稿导出层，不再改动 GPU 显示 layer revision。

4. 修正设置页误导项

- Web 运行时隐藏桌面端 autosave 参数。
- 仅保留 Web 草稿自动保存开关和保存间隔，避免用户误解。

## 回归链复盘

### 第一阶段：性能修复后，刷新恢复仍然缺内容

- 已经把保存从“更频繁地打断绘制”改成“空闲窗口/后台保存”后，体验明显提升。
- 但用户继续反馈刷新后有部分内容没有恢复。
- 最终确认不是“保存没触发”，而是保存时复用了旧 layer bytes。

### 第二阶段：为修复恢复缺内容，引入了更严重的显示回归

- 在修补 bytes 缓存策略时，一度把 cache invalidation 和 GPU layer revision 绑定。
- 这让 GPU 显示链路误以为图层状态需要重置，结果笔画提交后直接消失。
- 这是本次修复过程中最危险的一次回归，因为它不是“保存不对”，而是直接破坏了基础绘制。

### 第三阶段：回到正确边界，问题才真正收敛

- 最终方案明确分离两套状态：
  - GPU 显示状态：只服务实时绘制和提交显示；
  - Web draft export cache：只服务草稿导出复用。
- 边界拉开之后，性能、恢复完整性和实时显示才同时成立。

## 验证结果

- 类型检查：
  - `pnpm -s typecheck`
- 定向测试：
  - `pnpm vitest run src/stores/__tests__/settings.test.ts src/stores/__tests__/file.autosave.test.ts src/stores/__tests__/webDraftSaveQueue.test.ts src/utils/__tests__/pngEncode.test.ts src/components/SettingsPanel/__tests__/SettingsPanel.i18n.test.tsx src/components/Canvas/__tests__/useGlobalExports.test.ts`
- 结果：
  - `51/51` 通过
- 人工观察结果：
  - Web 端连续绘制不再被自动保存明显打断；
  - 刷新后最近笔画可恢复；
  - 笔画不再提交后消失；
  - Web 设置页不再展示无效的桌面端 autosave 参数。

## 经验沉淀

1. Web 草稿性能问题先查编码，再查存储

- 对于图像型快照保存，写库未必是主瓶颈，编码和 readback 往往更重。
- 以后看到“自动保存让绘制变卡”，优先分解为“导出、编码、写入”三段分别测。

2. “可复用缓存”必须区分普通保存和强制刷盘语义

- 普通后台保存可以接受更激进的缓存复用。
- `flush` / `beforeunload` / `pagehide` 这类路径应优先保证最新性，而不是最大化复用。

3. 导出缓存状态不能挪用显示状态

- 实时显示链路和持久化导出链路虽然都围绕 layer bytes，但生命周期和正确性约束不同。
- 一旦共用 revision 或复位逻辑，就很容易把“保存修复”变成“显示回归”。

4. 设置项必须和平台能力一一对应

- 只要某个设置在当前运行时无效，就不应该继续展示。
- 否则用户会基于错误 mental model 反馈问题，调试成本会被放大。

## 后续 Guardrail

1. Web 草稿链路改动时，固定回归三组场景

- 连续快速绘制时是否有明显卡顿。
- 刷新页面后最近笔画是否完整恢复。
- 笔画提交后是否仍稳定留在画布上。

2. 对草稿导出缓存增加边界约束

- 允许失效 Web draft export cache。
- 禁止通过 cache invalidation 去重置 GPU layer 显示状态。

3. 对保存链路保留最少但关键的观测日志

- DEV 下记录 trigger、导出层数、缓存复用层数、耗时。
- 后续再出现“保存了但恢复不对”时，可以先从导出行为而不是 UI 猜测入手。

4. 设置评审增加运行时可用性检查

- 新增或修改设置时，必须确认 Desktop/Web 两侧展示是否与实际能力一致。
