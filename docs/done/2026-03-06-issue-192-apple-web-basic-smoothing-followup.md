# Issue #192 Follow-up：Apple Web Basic Smoothing 交付说明

**日期**：2026-03-06  
**关联 Issue**：`#192`  
**目的**：补充说明本次实际交付内容，避免后续仅从合并标题误读功能范围。

---

## 1. 直接结论

`#192` 本次实际落地的是 **Apple Web PointerEvent 路径的 Krita Basic smoothing 第一阶段**，不是 Blender Bridge 相关工作。

本轮已完成：

1. 在前端输入主链中新增 tool-level smoothing session。
2. 第一阶段只实现 `basic`，不实现 `weighted / stabilizer / pixel perfect`。
3. 作用范围限制为 `pointerevent` 路径，避免影响 `wintab / macnative`。
4. 在画笔工具栏新增平滑开关，并进一步调整为紧凑图标按钮。
5. Web + macOS 默认开启 `basic smoothing`，便于 Apple Web 端直接验证。
6. 保持现有 Krita parity dab pipeline 与 GPU-first 渲染主链不变。

---

## 2. 代码落点

本次交付的核心文件包括：

- `src/engine/kritaParityInput/toolSmoothing/ToolSmoothingSession.ts`
- `src/engine/kritaParityInput/toolSmoothing/basicSmoothing.ts`
- `src/engine/kritaParityInput/pipeline/kritaPressurePipeline.ts`
- `src/stores/tool.ts`
- `src/components/Toolbar/BrushToolbar.tsx`
- `src/components/Canvas/useBrushRenderer.ts`
- `src/components/Canvas/index.tsx`

---

## 3. 验证结论

本轮已完成的相关验证：

1. `pnpm -s typecheck` 通过。
2. 与 smoothing / toolbar / tool store / pipeline 相关测试通过。
3. mac 网页端手测确认 smoothing 生效。

说明：

- 仓库当前 `pnpm build` 仍会触发既有的 Tauri 版本不一致检查：`tauri v2.10.2` 与 `@tauri-apps/api v2.9.1`。
- 该问题不是本次 `#192` 功能引入，但会影响依赖 `tauri build` 的全量桌面构建流程。

---

## 4. 范围边界

本次 follow-up 仅用于澄清 `#192` 的真实交付内容，不引入新功能，不改变已合并实现行为。
