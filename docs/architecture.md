# Sutu 架构概览

Sutu（速涂）是面向低延迟绘画（Wacom `< 12ms`）的跨平台绘画软件，主线为桌面端（Tauri 2 + Rust + React 18 + WebGPU），并支持 Web 预览与 iPad 原生分支（`apps/ipad-native/`，Swift/Metal）。

## 1. 分层与模块边界

```text
WinTab / MacNative / PointerEvent
  └─► UnifiedSessionRouterV3 + IngressGateStateV3   (单一输入入口)
        └─► Brush Pipeline (src/engine/, src/components/Canvas/)
              └─► WebGPU Stroke Buffer & Compositor (src/gpu/)  [GPU-First, 无实时 readback]
                    └─► Display / Explicit Export Readback
```

- **共享 Core（平台无关 Rust）**：`crates/sutu-core-formats/` 与 `src-tauri/src/core/` 承载 ABR/PAT/PSD/ORA 与跨端契约，严禁依赖 Tauri/React/WebGPU/Swift/Metal（由 `pnpm check:core-boundaries` 与 Cargo 依赖树强制隔离）。
- **桌面后端适配层（`src-tauri/`）**：原生数位板输入、本地文件与 `.sutu` workspace 持久化、Tauri IPC 命令。
- **前端应用层（`src/`）**：
  - `src/platform/adapter/tauri/`：唯一允许导入 `@tauri-apps/*` 的边界层（由 `pnpm check:tauri-imports` 守护）。
  - `src/commands/` & `src/shortcuts/`：统一命令注册表与快捷键运行时（`unified` 单模式）。
  - `src/stores/`：Zustand + Immer 状态管理。
  - `src/gpu/`：WebGPU 笔刷计算着色器与图层合成主链路。
- **iPad 原生分支（`apps/ipad-native/`）**：SwiftUI + UIKit/MTKView + Metal 渲染器，与桌面端共享格式契约。

## 2. 关键不变量

1. **输入单入口**：禁止在白名单外直接写入 `pendingPointsRef` / `inputQueueRef`（`.eslintrc.cjs` 拦截）；`native_pump` 仅用于 debug 兜底。
2. **GPU-First**：实时绘画禁止 GPU→CPU readback；导出与截图才显式分块 readback（历史设计见 `docs/done/2026-02-05-gpu-first-brush-design.md`）。
3. **浮选边界**：Canvas 浮选会话仅允许经 `src/components/Canvas/floatingEdit/public.ts` 等白名单访问（`pnpm check:floating-edit-boundaries` 守护）。
