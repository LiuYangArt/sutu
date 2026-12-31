# 2026-04-13 Artboard Startup / Restore Regression Chain Postmortem

## 1. Summary

这轮 artboard 模式问题不是单点 bug，而是三条链路连续失配：

1. 新建或重开 artboard 后，从 artboard 进入 canvas 时出现空白。
2. 启动阶段偶发 WebGPU validation error：`Destroyed texture used in a submit`，最近提交标签落在 `Preview Readback Encoder`。
3. 应用重启后如果上次停在 artboard 浏览态，启动时会先打开默认 canvas，再切回 artboard。

最终根因分别落在：artboard 项目快照恢复时机、GPU 启动预热的异步生命周期、以及启动恢复顺序的默认文档 bootstrap。修复后，artboard 能正确恢复画面，启动报错消失，且启动时会直接进入正确的 artboard / canvas 模式。

## 2. User Impact

**用户可见现象**:
- artboard 里能看到 canvas 缩略图有内容，但点进去编辑是白的。
- 新建 canvas 或重启软件进入软件时，控制台出现大量 GPU 报错。
- 上次停在 artboard 浏览界面时，下次启动会先闪一个普通 canvas。

**影响范围**:
- desktop / Tauri artboard 工作流。
- React development lifecycle 下的 GPU 初始化。
- 启动恢复路径（artboard restore 和普通文档 restore 的衔接）。

## 3. Root Cause

### 3.1 Artboard 预览与真实工程快照恢复不同步

artboard 卡片上显示的内容来自持久化预览图，这条链路已经有数据；但进入编辑态时真正依赖的是项目快照和图层图片重新灌入 `document + __loadLayerImages`。

问题本质是：
- preview 保存成功，不代表 project snapshot 已经在重开时正确回灌；
- “卡片有内容但编辑页空白”说明缩略图链路和真实文档链路不一致。

本轮修复把 artboard 恢复改成以 project snapshot 为准，并在恢复时等待图层加载器 ready 后再完成恢复，避免只恢复了文档元数据、却没把图层像素真正灌进去。

### 3.2 GPU 启动预热在 StrictMode 下存在异步生命周期竞态

启动报错的关键日志是：

```text
Destroyed texture [Texture "PingPong Texture A"] used in a submit
recentSubmitLabel: "Preview Readback Encoder"
```

这说明问题不在常规笔刷提交，而在 preview/readback 路径。进一步排查后确认：

- `useBrushRenderer` 在 mount 时立即创建 `GPUStrokeAccumulator` 并 `await prewarmDualStroke(...)`。
- React `StrictMode` 在开发环境会执行 mount -> unmount -> remount。
- 首个实例如果在 `prewarmDualStroke()` 未完成前就被 cleanup，旧实例仍可能在异步尾段继续触发 preview readback submit。
- 这样会形成“已经 destroy 的 ping-pong texture 仍参与 submit”的 validation error。

这里的根因不是 `PingPongBuffer.destroy()` 本身，而是“仍在 prewarm 的 accumulator 生命周期没有被安全取消”。

### 3.3 启动恢复顺序里存在无条件默认文档 bootstrap

即使 `App.tsx` 后面已经按顺序调用：

```ts
await restoreArtboardOnStartup();
await restoreOnStartup();
```

但在它们之前，应用 mount 时会先无条件执行一次：

```ts
initDocument({ width: 1920, height: 1080, dpi: 72 });
```

同时 `useArtboardStore` 初始 `appMode` 还是 `canvas-edit`。结果就是：

- 首屏先按 canvas-edit 渲染 Canvas；
- 默认 1920x1080 文档先被创建；
- 等 artboard 恢复跑完后，再切到 artboard。

所以用户看到“先打开一个 canvas，再打开 artboard”不是错觉，而是当前启动链路设计本身就会这样做。

## 4. Fixes

### 4.1 Artboard 恢复链路

- 修正 artboard 持久化与项目快照桥接，让恢复以 project snapshot 为准。
- 恢复时等待图层加载器可用后再把图层图片灌回 document。
- 补充 artboard persistence / projectBridge 回归测试，覆盖“卡片有预览但编辑态也必须还原真实内容”的场景。

### 4.2 GPU 启动竞态

- 将 `useBrushRenderer` 的 GPU 初始化抽到独立 helper：`initializeBrushRendererGpu()`。
- 引入 `pendingGpuBuffer + cancelled` 生命周期控制。
- 只有 `prewarmDualStroke()` 完成且未取消时，才把实例挂到 `gpuBufferRef.current`。
- 如果 hook 在 prewarm 中途 unmount，不立即 destroy pending 实例，而是等异步尾段自行收尾，避免 destroy 后继续 submit。
- 新增 `useBrushRenderer.gpuInitCancellation.test.ts` 锁住回归。

### 4.3 启动默认 canvas 闪屏

- 移除启动时无条件 `initDocument(1920x1080)` 的逻辑。
- 启动顺序改成：先 `restoreArtboardOnStartup()`，再 `restoreOnStartup()`，只有两者都失败才创建默认文档。
- 新增 `artboard/startup.ts`，把“根据持久化会话推断初始模式”的逻辑单独收口。
- `useArtboardStore` 初始 `appMode` 改为基于持久化 session 推断：
  - linked canvas session -> `canvas-edit`
  - recent board only -> `artboard-browse`
  - no artboard target -> `canvas-edit`
- 新增 `startup.test.ts` 回归测试。

## 5. Verification

已通过：

```bash
pnpm -s typecheck
pnpm test -- --run src/artboard/__tests__/startup.test.ts src/artboard/__tests__/persistence.test.ts src/components/Canvas/__tests__/useBrushRenderer.gpuInitCancellation.test.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --paths "src/App.tsx,src/stores/artboard.ts,src/artboard/startup.ts,src/artboard/__tests__/startup.test.ts,src/components/Canvas/useBrushRenderer.ts,src/components/Canvas/brushRenderer/gpuInit.ts,src/components/Canvas/__tests__/useBrushRenderer.gpuInitCancellation.test.ts"
```

验证结论：
- 启动时不再出现 `Preview Readback Encoder` / destroyed texture 报错。
- artboard 进入 canvas 编辑态时不再空白。
- 上次停在 artboard 浏览态时，重启后直接进入 artboard，不再先创建默认 canvas。
- 标准验证全部通过；当前只剩 file-size guardrail warning，不阻塞提交。

## 6. Lessons Learned

1. 缩略图链路和真实文档链路必须分别验证，不能因为 artboard 卡片有图就默认恢复成功。
2. 所有 GPU 启动预热都必须按“可取消异步任务”设计，尤其是在 React StrictMode 下。
3. 启动恢复路径不能先做默认 bootstrap，再做真实恢复；正确顺序应该是“恢复优先，默认值兜底”。
4. `appMode` 这类启动分支状态如果有持久化来源，初始值就应直接按持久化推断，不能先给一个通用默认值再异步纠正。

## 7. Follow-up Guardrails

1. 新增任何“预览图 + 正式内容”双链路功能时，必须补一条“预览可见但正式恢复仍正确”的回归测试。
2. 所有启动期 GPU prewarm / warmup helper 必须显式说明 cancel / cleanup 语义。
3. 启动 restore 相关改动必须检查是否存在先行 bootstrap 文档或默认路由闪屏。
4. `docs/postmortem/` 中出现过的 destroyed texture 类问题，后续优先先查异步生命周期竞态，再查底层 GPU 资源销毁实现。