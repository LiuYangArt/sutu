# Canvas Return Dirty-Tile Optimization Plan

> 日期：2026-04-19  
> 状态：Implemented（含一次回归修正）  
> 计划置信度：0.95（高）  
> 关联文档：  
> [2026-04-13-artboard-canvas-latency-optimization-plan.md](./2026-04-13-artboard-canvas-latency-optimization-plan.md)  
> [2026-04-15-desktop-artboard-ux-fix-plan.md](./2026-04-15-desktop-artboard-ux-fix-plan.md)  
> [2026-04-17-desktop-artboard-canvas-performance-optimization-plan.md](./2026-04-17-desktop-artboard-canvas-performance-optimization-plan.md)  
> 一句话结论：本次只优化桌面 `.sutu` 的 `canvas -> artboard` 退出编辑链路，不改变 app 退出仍会保存的语义；核心做法是让 tile-native return commit 默认走“preview-preserving shell + dirty tile payload”，保留高清 flattened preview、裁掉 layer PNG bytes，避免退出编辑时再构建 full layer snapshot。

---

## 1. 目标

本计划只解决一个明确问题：

> 桌面端从 `canvas` 退出回 `artboard` 时，虽然已经有 background return commit，但体感仍明显慢于 web；目标是在不牺牲 durable save 的前提下，把退出编辑主路径压到接近“autosave 不会卡”的手感。

本计划不追求一次性解决全部 artboard 性能问题，而是聚焦当前最高 ROI 的 return path：

1. **体验结果**：点击返回后更快回到 artboard，减少退出瞬间的顿挫与拖拽被抢主线程的感觉。
2. **工程结果**：让前端 return contract 与现有 `.sutu` dirty-tile benchmark 对齐，避免“代码路径”和“benchmark 假设”长期分叉。

---

## 2. 范围与边界

### 2.1 范围内

本次覆盖：

1. `canvas -> artboard` 的 `.sutu` tile-native return commit。
2. `startBackgroundReturnCommit(...)` 的 snapshot build 策略。
3. 与 return commit 直接相关的内存 preview 更新、managed snapshot 写回 contract、单元测试。
4. 现有 `pnpm benchmark:workspace` 的使用方式与必要的小幅说明更新。

### 2.2 范围外

本次不做：

1. app 退出时的保存语义调整。
2. ORA / PSD source project return write 逻辑重构。
3. `artboard -> canvas` enter 冷路径优化。
4. browse 模式的 metadata-only persist 频率治理。
5. 新建独立 benchmark 基础设施。

### 2.3 明确约束

用户已明确要求：

1. **app 退出时仍然要保存**，不做更激进的语义收口。
2. 本轮优化重点是 **dirty tile** 路径，这也是 `.sutu` 自定义格式存在的核心意义。
3. 现有 benchmark 工具优先复用，只有在它不能回答本问题时才做最小必要修改。

---

## 3. 现状与根因

### 3.1 当前 return 流程并非纯“写盘慢”

当前 `returnToBoardAction(...)` 的行为是：

1. 先切回 `artboard-browse`。
2. 再异步启动 `startBackgroundReturnCommit(...)`。
3. return commit 内部会构建 snapshot、刷新 preview、再保存 board。

从 UI 结构上看，这已经不是“同步等 Rust 保存完成再切页”的老问题；但当前体感仍不够顺，说明瓶颈并不只在 SQLite 提交。

### 3.2 退出编辑时仍会构建 full snapshot

当前 tile-native return commit 即使走 `.sutu` dirty tile 语义，也会默认调用：

```ts
buildCurrentProjectSnapshot({
  includeThumbnail: true,
  includeFlattenedImage: true,
  includeLayerPngBytes: true,
});
```

这意味着退出编辑时仍然会：

1. 导出每层 PNG。
2. 导出 flattened PNG。
3. 再构建用于 preview 与 managed snapshot 的 full snapshot。

这部分发生在前端 snapshot build 阶段，正是用户会直接感到“退出一下还是不够顺”的主要来源。

### 3.3 backend benchmark 其实已经接近目标 contract

现有 `pnpm benchmark:workspace` 的 dirty-tile save 场景，使用的是：

1. `managed_snapshot_write_mode = dirty`
2. `dirty_tile_payloads_by_item`
3. `make_project_shell_for_item(...)`

其中 `make_project_shell_for_item(...)` 本身就是：

1. 有尺寸与图层元数据。
2. 没有 layer PNG bytes。
3. 保留 flattened preview。
4. 保留 thumbnail。

也就是说，**现有 benchmark 的 durable side 已经在测我们希望前端 return path 最终对齐的 contract**。这很关键，因为它意味着：

1. benchmark 不需要重写。
2. 本轮更像是在让真实前端路径补齐到现有 benchmark 语义。

---

## 4. 优化目标

本次优化要达成的不是“完全不保存”，而是把 return commit 分成两层：

1. **退出编辑体验层**：尽快完成 mode switch，并把必须的 preview / metadata 准备好。
2. **durable save 层**：继续保存 `.sutu`，但只提交 dirty-tile 路径真正需要的最小 snapshot shell。

换句话说，return commit 仍然会保存，只是不再默认携带 full snapshot 的所有二进制负担。

---

## 5. 方案选择

### 方案 A：保留 current behavior

效果：不改语义，继续在 tile-native return 时构建 full snapshot。

优点：

1. 风险最低。
2. 不影响 warm cache 的现有行为。

缺点：

1. 正是当前用户不满意的路径。
2. 不能体现 `.sutu` dirty tile 设计的价值。

结论：不选。

### 方案 B：tile-native return 改为 slim snapshot shell

效果：当满足 `.sutu + dirty tile + 无 resize 风险` 时，return commit 改为构建：

1. 图层元数据。
2. flattened preview。
3. thumbnail。
4. dirty tile payload。

不再默认构建：

1. layer PNG bytes。

优点：

1. 直接打掉退出编辑时最重的前端 snapshot build。
2. 与现有 workspace benchmark 语义对齐。
3. 不改变 app-exit 保存语义。

缺点：

1. return 后的 in-memory canvas cache 不再自动持有 full raster payload。
2. 某些需要完整 snapshot 的高风险场景仍要回退。

结论：**本次选择该方案。**

### 方案 C：改 app-exit save 语义

效果：把 app 退出改成 bounded async finalization 或 metadata-only flush。

优点：

1. 退出应用时也可能更顺。

缺点：

1. 不符合用户本轮明确要求。
2. 风险点在生命周期与恢复语义，不该和本轮 return 优化绑在一起。

结论：本次明确不做。

---

## 6. 选定方案设计

### 6.1 触发条件

只在以下条件同时满足时启用 slim return snapshot：

1. 当前 runtime 为 `tauri`。
2. 当前 linked session 对应 `.sutu` board。
3. 当前 return commit 有 dirty tile snapshot。
4. 当前没有 `pendingResizeSync`。

只要任一条件不满足，就回退到现有 full snapshot build。

这样做的原因是：

1. `.sutu` 才有 tile-native durable path。
2. dirty tile snapshot 存在时，才有意义跳过整层 PNG。
3. resize 场景更容易涉及尺寸、空白区域、tile head 清理风险，本轮保持保守。

### 6.2 slim snapshot 的内容

slim snapshot 只包含：

1. width / height / dpi。
2. layers 元数据。
3. `flattenedPngBytes`。
4. `thumbnailPngBytes`。

不包含：

1. `layerPngBytes`

这样可以满足两件事：

1. `applySnapshotToBoard(...)` 仍能优先用最新 flattened preview 立即刷新 artboard。
2. `.sutu` 保存时继续避免逐层 PNG 导出，而像素增量走 dirty tile payload。

### 6.3 对 managed snapshot 持久化的影响

return commit 写 board 时仍然保持：

1. `managedSnapshotWriteMode = 'dirty'`
2. `previewWriteMode = 'dirty'`
3. `dirtyTilePayloadsByItem` 继续提交

变化点只在于：传入 `managedSnapshots` 的 dirty item 不再是 full snapshot，而是 slim snapshot shell。

这与 benchmark 当前的 `make_project_shell_for_item(...)` 完全一致。

### 6.4 对 preview 更新的影响

当前 `resolvePreviewDataUrl(...)` 会优先使用 `flattenedPngBytes`，其次使用 `thumbnailPngBytes`。

因此 slim snapshot 仍能立即刷新 preview，而且必须保留：

1. `flattenedPngBytes` 作为 artboard 主显示图。
2. `thumbnailPngBytes` 作为轻量兜底。

这也是本计划在实现阶段吸取回归教训后修正过的最终 contract。

### 6.5 对 warm cache 的影响

本轮接受一个保守 tradeoff：

1. tile-native slim snapshot return 后，store 内的 `managedSnapshots` 将是轻量 shell，而不是 full raster snapshot。
2. 若某些后续 warm enter 真需要完整 raster payload，则继续依赖：
   - background canvas workspace 保活
   - transport load / disk fallback

这比在退出编辑瞬间强行导出 full snapshot 更符合当前用户目标。

---

## 7. benchmark 策略

### 7.1 现有 benchmark 是否可直接用

结论：**可以直接用，而且已经很接近目标。**

原因：

1. `pnpm benchmark:workspace` 的 dirty-tile save 场景，当前就是“thumbnail shell + dirty tile payload”。
2. 这正是本次 return 优化后的 durable contract。

因此本轮不需要额外新建 benchmark binary。

### 7.2 benchmark 还能证明什么

本轮 benchmark 主要用于回答：

1. dirty-tile durable save 侧是否仍然保持轻量。
2. interleaved metadata-only / dirty-tile save 是否仍然稳定。
3. 我们没有意外把 `.sutu` backend path 拉回 full snapshot 写入。

### 7.3 benchmark 不能独立证明什么

现有 benchmark 仍不能直接证明：

1. 前端 `return snapshot build` 主线程 ms 是否下降。
2. 真实 UI 退出编辑手感是否达到 web parity。

因此本轮验收需要两类证据同时存在：

1. `pnpm benchmark:workspace`
2. return commit 相关 TS 单测与现有 perf 埋点的逻辑一致性

如果 benchmark 通过，但 return path 单测没有覆盖 slim snapshot 分支，则不算完成。

---

## 8. 实施步骤

### Phase 1：文档与边界冻结

完成标准：

1. 方案文档落在 `docs/plans/`。
2. 明确记录“app 退出仍会保存”。
3. 明确记录“只优化 `.sutu` dirty-tile return path”。

### Phase 2：实现 slim return snapshot

完成标准：

1. tile-native `.sutu` return commit 默认不再请求 `includeFlattenedImage: true`。
2. tile-native `.sutu` return commit 默认不再请求 `includeLayerPngBytes: true`。
3. resize / 非 `.sutu` / 无 dirty tile 时，仍保持原有 full snapshot 回退逻辑。

### Phase 3：测试与 benchmark 回归

完成标准：

1. 单测覆盖 slim snapshot 与 fallback 两条路径。
2. `pnpm benchmark:workspace` 跑通。
3. 验证结果中 dirty-tile 场景没有回退为 full snapshot 风格的 durable save。

---

## 9. 验收标准

### 9.1 体验验收

1. 从 `canvas` 返回 `artboard` 时，第一感知应明显更接近 autosave 的顺滑感。
2. 返回后 preview 仍会立即更新，不出现明显长时间旧图停留。
3. app 退出保存语义不变。

### 9.2 工程验收

1. tile-native `.sutu` return path 的单测明确断言 slim snapshot contract。
2. 非 tile-native 或 resize 风险场景，单测明确断言仍走 full snapshot。
3. `pnpm benchmark:workspace` 成功跑通。

### 9.3 风险验收

1. 不允许因为 slim snapshot 而破坏 `.sutu` dirty-tile durable save。
2. 不允许因为本次优化误改 app-exit 保存链路。
3. 不允许把非 `.sutu` 路径错误带入新语义。

---

## 10. 风险与控制

### 风险 1：thumbnail-only preview 不如 flattened 精确

应对：

1. artboard 卡片预览本轮只要求“及时、足够准确”，不要求 full flattened fidelity。
2. 若后续确实发现 thumbnail 质量不足，再单独讨论 preview fidelity，不与 return 主线程成本绑在一起。

### 风险 2：某些 resize / layer-structure 场景需要 full snapshot

应对：

1. 本轮把 `pendingResizeSync` 直接列为 slim path 禁区。
2. 保留原有 full snapshot fallback。

### 风险 3：warm cache 行为变化

应对：

1. 明确接受 slim return 后缓存更轻这一 tradeoff。
2. 后续若 warm enter 出现新问题，再单独优化 enter cache，不把 full snapshot 导出重新塞回 return 主路径。

---

## 11. 直接结论

本轮最合理的做法不是取消保存，也不是改 app 退出语义，而是：

1. 保持 app 退出时仍会保存。
2. 保持 `.sutu` dirty-tile durable save。
3. 只把 `canvas -> artboard` 的 tile-native return commit 从 full snapshot 改成 slim snapshot shell。

这样既能兑现 `.sutu` 自定义格式的核心价值，也能在最小风险下把“退出编辑还是不够顺”的问题真正压下去。
