# GPU Stroke Accumulator Host Contract 漂移复盘（2026-03-17）

**日期**：2026-03-17  
**状态**：已修复并验证

## 背景

在完成 `#224` 的 lasso hold + spline selection 改动后，用户反馈“画笔完全画不出来”，前端 console 先后出现两类异常：

1. `TypeError: this.recordSubmit is not a function`
2. `TypeError: host.applyStrokeLevelPatternPass is not a function`

两条报错都发生在 GPU 画笔主链，且都会在 `finishCurrentStroke` 阶段把整条实时绘制链路打断。

## 现象与线索

1. 首个错误出现在 `GPUStrokeAccumulator.submitEncoder()` 内部，调用栈落在 `primaryFlush -> finalizePrimaryFlush -> submitEncoder`。
2. 修掉首个错误后，新的错误继续出现在 `dualPost -> applyStrokeAccumulatorDualBlend`，说明不是单一函数实现错误，而是 host 组装/拆分边界存在系统性问题。
3. 错误都不是 shader dispatch failure，而是 JavaScript 侧在调用 host 方法时直接抛异常，因此优先排查 TS 拆分后的接口契约，而不是 GPU 算法本身。

## 根因

根因是 **GPU stroke accumulator 模块拆分后，host contract 同时出现了“未绑定实例方法”和“接口漂移”两类问题**。

### 1. `primaryFlush` 直接透传实例方法，导致 `this` 丢失

`src/gpu/strokeAccumulator/primaryFlush.ts` 在构造 `createPrimaryFlushFinalizeHost(...)` 时，直接把这些实例方法当普通函数字段透传：

1. `submitEncoder`
2. `applyWetEdgeToDisplay`
3. `submitStrokeLevelPostProcess`
4. `requestPreviewUpdate`
5. `addPendingPreviewRect`

其中 `submitEncoder()` 内部依赖 `this.recordSubmit(label)`。  
一旦通过未绑定引用调用，`this` 就不再是 `GPUStrokeAccumulator` 实例，于是直接抛出 `this.recordSubmit is not a function`。

### 2. `dualPost` 的 host 接口已更新，但 `GPUStrokeAccumulator` 没同步补齐实现

`src/gpu/strokeAccumulator/dualPost.ts` 依赖 host 提供：

1. `applyStrokeLevelPatternPass()`
2. `beginWetEdgeDebug()`
3. `endWetEdgeDebug()`

但 `GPUStrokeAccumulator` 类在前期拆分后只保留了：

1. `shouldUseStrokeLevelPatternPass()`
2. `submitStrokeLevelPostProcess()`
3. `applyWetEdgeToDisplay()`

也就是说，`dualPost` 的 host contract 已经向“更细粒度 helper”演进，但 façade 类没有同步补齐同名包装方法，形成接口漂移。  
最终 dual blend 阶段在读取 `host.applyStrokeLevelPatternPass` 时直接得到 `undefined`，导致整条链路继续中断。

## 修复方案

### 1. 给 `primaryFlush` 的 finalize host 统一加显式 wrapper

核心目标：**不再把依赖实例状态的方法裸传出去**。

做法：

1. 在 `primaryFlush.ts` 中把 finalize host 需要的五个回调统一收口为显式 wrapper。
2. 所有回调都通过 `host.xxx(...)` 执行，保证运行时 `this` 仍然绑定到真实实例。

### 2. 在 `GPUStrokeAccumulator` façade 中补回缺失的 host 能力

核心目标：**让 façade 与拆分后的模块 contract 保持一致**。

做法：

1. 新增 `applyStrokeLevelPatternPass()`，内部转发到 `applyStrokeAccumulatorPatternPass(this, ...)`。
2. 新增安全的 `beginWetEdgeDebug()` / `endWetEdgeDebug()` 默认实现，避免 dual wet-edge 分支再次因 hook 缺失崩溃。

### 3. 补回归测试，覆盖两个故障面

新增/补强的测试重点：

1. `flushBatch` / `flushTextureBatch` 调用 finalize host 回调时，仍然使用原始 host 的 `this`。
2. `applyDualBlend` 在普通 dual blend 和带 wet-edge 的 dual blend 下，都不会再因为 host contract 缺失而抛异常。

## 验证

1. `pnpm -s typecheck` 通过。
2. `pnpm -s vitest run src/gpu/GPUStrokeAccumulator.texturePostProcess.test.ts` 通过。
3. `pnpm -s test` 通过。
4. `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json` 通过。

## 经验沉淀

1. **模块拆分后，host interface 不是“文档”，而是运行时契约**。拆 helper 时必须同步核对 façade 是否仍然完整实现了这些入口。
2. **凡是依赖 `this` 的实例方法，都不能裸透传给 helper host**。要么显式 `bind`，要么统一包一层 wrapper，优先后者。
3. **GPU 回归若直接表现为 `TypeError`，先查 TS host contract，再查 shader / uniform / render graph**，这样能更快缩小范围。
4. **双阶段报错通常不是两个独立 bug，而是一条拆分回归链**。修完第一层后要继续沿调用栈排查相邻 contract，而不是在首条报错消失后立即收工。
