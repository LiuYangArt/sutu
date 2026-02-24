# Blender Bridge：Cycles 采集策略文档

**日期**: 2026-02-23
**适用范围**: `sutu_blender_bridge`（Blender 插件侧为主）
**关联**:

1. `docs/plans/2026-02-23-issue-158-blender-bridge-v2-implementation-plan.md`
2. `docs/design/2026-02-23-bridge-shm-and-transport-strategy.md`

参考blender 插件F:\CodeProjects\BlenderLayer

## 1. 直接结论

1. `CYCLES + RENDERED` 不应继续按“实时 viewport 抓帧”口径处理。
2. 推荐独立降级到 `Render Result` 路径，优先保证结果正确性和稳定性。
3. 非 Cycles 场景继续走现有实时采集链路，避免误伤性能。

---

## 2. 问题定义

在 `CYCLES + RENDERED` 场景，实时 viewport 抓帧常出现：

1. 内容不完整或与最终渲染不一致；
2. 延迟明显波动；
3. draw handler 触发节奏不稳定，导致推流帧间隔不可控。

---

## 3. 已有证据

### 3.1 旧 BlenderLayer 经验

1. 旧插件明确提示：`Cycles is only supported in render result mode`。
2. 旧插件在 Cycles 路径中使用 `bpy.ops.render.render(..., use_viewport=False)`。
3. 旧插件通过 render handlers（如 `render_write`、`render_cancel`）回传结果并处理取消/恢复流程。

### 3.2 官方 API 可用路径

1. `gpu.types.GPUOffScreen.draw_view3d`：适合常规 Viewport 实时采集。
2. `bpy.ops.render.render` / `bpy.ops.render.opengl`：适合降级稳定链路。
3. `bpy.app.handlers.render_write / render_cancel / render_complete`：适合渲染生命周期同步。

参考文档：

1. https://docs.blender.org/api/current/gpu.types.html
2. https://docs.blender.org/api/current/bpy.ops.render.html
3. https://docs.blender.org/api/current/bpy.app.handlers.html

---

## 4. 推荐策略（分级）

1. **Level C1（默认）**
   非 `CYCLES + RENDERED`：保持当前实时链路（offscreen/active framebuffer）。

2. **Level C2（自动降级）**
   `CYCLES + RENDERED`：切换到 `Render Result` 模式：
   - 不追求每帧实时；
   - 采用事件触发 + 节流（如 1~3 FPS 或 dirty settle 后单帧）；
   - 通过 render handlers 回收结果并送入统一发送链路。

3. **Level C3（用户可见状态）**
   插件 UI 明确显示 `cycles_render_result`，避免用户误判为实时 viewport 推流。

---

## 5. 最小实现建议

1. 在 `operators/stream.py` 增加 engine/shading 检测：
   - `engine == 'CYCLES' && shading == 'RENDERED'` 进入 C2。
2. 新增 `bridge/cycles_capture.py`：
   - 管理 render 请求、handler 注册/反注册、超时和取消处理。
3. 复用现有 `frame_sender` 数据发送：
   - 结果统一转换为 RGBA bytes，再走 `FrameMeta + shm/tcp`。
4. 补充错误码和状态：
   - `E_CYCLES_RENDER_TIMEOUT`
   - `E_CYCLES_RENDER_CANCELLED`
   - 状态标签：`cycles_render_result`

---

## 6. 验收口径

1. `CYCLES + RENDERED` 下结果内容正确，稳定可复现。
2. 非 Cycles 场景不回归（EEVEE/Material Preview 保持实时链路）。
3. 引擎切换时策略自动切换且无资源泄漏。
4. 错误提示可行动（超时、取消、输出路径不可用等）。

---

## 7. 测试清单增补

1. 引擎切换触发策略切换（Cycles <-> Eevee）。
2. `render_write/cancel/complete` 生命周期测试。
3. 节流策略下帧率、稳定性与重连恢复验证。
4. 长时运行（>=10 分钟）无 handler 泄漏、无线程残留。
