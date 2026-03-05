# 2026-03-05 Web ABR Import Runtime Unreachable And Duplicate Warning UX

## 背景

- 时间：2026-03-05
- 场景：Web 端从 Brush Library/Brush Presets 导入 `@abr\` 测试文件。
- 初始现象：导入即报 `RuntimeError: unreachable`，无法产出任何笔刷。
- 后续现象：修复后可导入，但会出现 `duplicate brush id(s) were remapped...` 红色提示，用户误以为导入失败。

## 影响

- Web ABR 导入主流程中断，#176 的核心目标（Web 可用导入）不可达。
- 非致命提示以错误样式展示，造成“导入成功但看起来像失败”的 UX 噪音。

## 根因拆解

1. WASM 环境时间 API 使用不兼容（主因）

- ABR WASM 路径里存在对 `Instant::now` / `SystemTime::now` 的直接依赖。
- `wasm32-unknown-unknown` 下这类调用会触发 panic，最终在 JS 侧表现为 `RuntimeError: unreachable`。

2. UUID 随机种子路径未做 wasm 分支

- `uuid::rand_u128()` 在 wasm 目标仍走 `SystemTime` 路径，导入过程中再次触发 panic。

3. duplicate id 提示语义正确但展示层级不合理

- 部分 ABR 文件内部本来就有重复 brush id。
- 导入实现会自动 remap 以保证结果稳定，这属于“已恢复的非致命情况”，不应和失败提示同级展示。

## 修复动作

1. 修复 wasm 时间来源

- `crates/sutu-abr-wasm/src/lib.rs` 增加 `now_ms()` 运行时分支：
  - `wasm32` 使用 `js_sys::Date::now()`。
  - 非 wasm 保持系统时间实现。
- 替换原有直接依赖 `Instant/SystemTime` 的时间读取点。

2. 修复 UUID 生成 wasm 路径

- `src-tauri/src/abr/types.rs` 中 `uuid::rand_u128()` 增加 `#[cfg(target_arch = "wasm32")]` 分支。
- wasm 下改用可用时间源参与 seed，避免 `SystemTime::now` panic。

3. 调整 warning 可见性策略

- `src/utils/abrImportService.ts` 中将 `duplicate_brush_id` 归类为隐藏 warning code。
- UI 仅展示对用户可操作/可决策的 warning；duplicate remap 不再弹红条。

## 验证结果

- 使用 `@abr\202002.abr`、`@abr\liuyang_paintbrushes.abr`、`@abr\20240429.abr` 复测：
  - Web 导入可完成；
  - 笔刷/笔尖可见并可应用；
  - 不再出现 `RuntimeError: unreachable`；
  - duplicate id 非致命提示不再打断界面。

## 经验沉淀

1. wasm 路径禁止直接依赖 `std::time` 不兼容实现

- 所有时间/随机 seed 入口必须先做 target 分支，再进入业务逻辑。

2. Panic 到 JS 侧会被“压扁”为 unreachable

- 一旦看到 `RuntimeError: unreachable`，优先排查 wasm panic 源（特别是时间、随机、未实现 syscall）。

3. 警告分级必须贴合用户决策

- “系统已自动修复且无动作需求”的 warning 默认隐藏或降级，不与真正失败共用错误通道。

## 后续 Guardrail

- 新增/改动 WASM crate 时，代码评审增加一条：禁止未分支的 `Instant::now/SystemTime::now` 直接调用。
- 导入 warning 统一走 code 分级：`fatal`（必须展示）/`actionable`（建议展示）/`informational`（默认隐藏）。
- 每次 ABR 导入链路变更后，固定回归 `@abr\` 样本集，至少覆盖“可导入 + 可应用 + 无 runtime unreachable”。
