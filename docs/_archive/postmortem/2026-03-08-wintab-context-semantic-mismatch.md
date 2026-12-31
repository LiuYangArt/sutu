# 2026-03-08 WinTab 多屏映射复盘：把 Digitizing context 输出误当成屏幕像素导致笔迹落到画布外

## 结论

本次 `PR #205` 试图通过优先使用 `lcOutOrgXYZ/lcOutExtXYZ` 修复 WinTab 在多屏下的偏移，但根因并不是“虚拟桌面 fallback 太粗糙”，而是 **把 Digitizing context 的输出坐标空间误当成了稳定的屏幕像素语义**。

在用户的三屏、不同 DPI scale、Wacom 映射到单一显示器的环境中，WinTab 返回的 `lcOut*` 与 `lcIn*` 同量级，实际语义仍然是 tablet counts。当前实现据此计算出的 `screen_x_px/screen_y_px` 已经失真，导致前端继续换算后把 dab 画到可视画布之外，表现为“WinTab 有 live input，但画布上画不出来”。

本次结论是：**不要继续围绕 `lcOut*` 做 heuristic。应按 Wacom 官方语义改为基于 `WTI_DEFSYSCTX` 提供的位置坐标链路重做。**

---

## 现象

用户环境：

1. Windows。
2. 三台显示器，布局横向排列。
3. 显示器 DPI scale 不一致。
4. Wacom 控制面板将数位板映射到中间主绘图屏。

复现结果：

1. Web / PointerEvent 可以正常绘制。
2. Desktop / WinTab 在设置面板里能看到 live input 更新。
3. 画布上实际没有可见笔迹。
4. 前端 trace 显示 native 点已进入消费链，但坐标量级异常。

---

## 关键证据链

### 1. 前端 trace 证明“不是没收到点，也不是没出 dab”

trace 文件：`C:\Users\LiuYang\AppData\Roaming\com.sutu\debug\tablet-input-trace.ndjson`

分析结果表明：

1. `frontend.recv.native_v3` 存在，说明 Rust WinTab 后端确实在发点。
2. `frontend.ingress.native_tick_consume` 存在，说明前端统一入口也确实在消费这些点。
3. `frontend.canvas.consume_point` 与 `frontend.canvas.dab_emit` 存在，说明笔刷引擎确实发出了 dab。
4. 但同批次的坐标出现巨大偏差：
   1. DOM/Pointer 路径的 `mapped_canvas_x/y` 在约 `1400 x 650` 量级。
   2. WinTab 路径的 `mapped_canvas_x/y` 却在约 `25000 x 15000` 量级。

这说明症状不是“没有绘制”，而是“绘制发生在可视画布之外”。

### 2. Rust WinTab trace 证明失真从后端就已经开始

关键日志：

1. `Context map in_org=(0, 0), in_ext=(44800, 29600), out_org=(0, 0), out_ext=(44800, -29600)`
2. `raw_x=24740 raw_y=9999 screen_x_px=24740.00 screen_y_px=9999.00`

这里有两个决定性事实：

1. `out_ext` 与 `in_ext` 同量级，明显不像屏幕像素矩形，更像 tablet native counts。
2. `screen_x_px` 直接等于 `raw_x`，说明当前代码把 tablet counts 原样当成 screen pixels 使用了。

因此，偏移问题在 Rust → 前端之前就已经发生。

---

## 官方文档依据

Wacom 官方文档明确区分了两类默认 context：

1. `WTI_DDCTXS` / `WTI_DEFCONTEXT`：Digitizing context，返回 **tablet count data**。
2. `WTI_DEFSYSCTX`：System context，返回 **system pixel data (dpi adjusted)**。

同时，官方说明三组映射属性的语义分别是：

1. `InOrg/InExt`：tablet 输入区域（tablet counts）。
2. `OutOrg/OutExt`：Digitizing context 的输出坐标空间。
3. `SysOrg/SysExt`：System context 的系统坐标输出区域。

对于应用类型，Wacom Support 还特别强调：

1. CAD / digitizing / template 之类应用需要精确控制物理映射。
2. Painting / drawing 程序通常不属于这一类。
3. 多数情况下，Wacom 允许用户自定义映射优先于应用自己修改 context。

参考：

1. [Wintab Basics](https://developer-docs.wacom.com/docs/icbt/windows/wintab/wintab-basics/)
2. [Wintab Reference](https://developer-docs.wacom.com/docs/icbt/windows/wintab/wintab-reference/)
3. [Wintab Support FAQ](https://developer-support.wacom.com/hc/en-us/articles/12844524637975-Wintab)

---

## 根因

当前实现是：

1. 通过 `WTI::DEFCONTEXT` 获取默认 context。
2. 打开 `CXO_SYSTEM`。
3. 继续把 `lcOutOrgXYZ/lcOutExtXYZ` 解释为屏幕映射区域。

这条链路混合了两种语义：

1. `WTI_DEFCONTEXT` 本质是 Digitizing context 模板。
2. `CXO_SYSTEM` 只是控制系统光标行为，不会把 Digitizing context 自动提升为“稳定的屏幕像素 contract”。
3. `lcOut*` 的官方定义只是“context output coordinate space”，并不保证它等于真实 monitor pixel rect。

因此，`PR #205` 的核心前提——“只要 `lcOut*` 有效，就应优先作为 monitor mapping”——在真实 Wacom 多屏环境下不成立。

---

## 为什么不应继续做 heuristic

继续围绕 `lcOut*` 做“看起来像屏幕就信、否则 fallback”的策略，仍然不够稳健：

1. 它仍然在猜 driver 输出语义，而不是使用官方 contract。
2. 多屏、混合 DPI、屏幕重排、驱动升级都可能改变 `lcOut*` 的表现。
3. heuristic 即使在当前机器通过，也不能证明在其他 Wacom 机型或驱动版本上正确。

这类问题的修复原则应该是：**回到 API 语义层修正，而不是对误用语义做二次猜测。**

---

## 正确方向

应按 Wacom 官方语义重做位置坐标链路：

1. 位置坐标改用 `WTI_DEFSYSCTX` 获取 system pixel data（dpi adjusted）。
2. 前端只保留 `screen -> client -> canvas` 的正常转换。
3. 不再从 `lcOut*` 反推 monitor mapping。
4. 若必须显式查看系统映射区域，应使用 `lcSysOrg/lcSysExt` 的语义，而不是 `lcOut*`。
5. 多屏或驱动配置变化时，处理 `WT_INFOCHANGE` / context update，必要时重建 context。

---

## 对当前 PR 的处理建议

1. 当前 `PR #205` 不应按现方案合并。
2. Review 应明确指出：问题不在边界条件，而在 context 语义使用错误。
3. 后续应新开修复任务或重写本 PR，方案切换为 `WTI_DEFSYSCTX`。

---

## 经验沉淀

1. 输入后端问题优先先确认“API contract 是否用对”，不要一上来围绕异常值做 heuristic。
2. `Digitizing context` 和 `System context` 的语义必须严格区分；`CXO_SYSTEM` 不是语义替代品。
3. 对绘画类应用，应尊重用户在 Wacom 控制面板中的 monitor mapping，而不是在应用内重新猜映射区域。
4. 多屏 + 混合 DPI 是 WinTab 验证必测项；单屏验证不足以证明方案正确。
5. 对输入问题的 trace 设计应覆盖“Rust 原始包 -> 前端入口 -> 画布消费 -> dab 输出”全链路，否则容易误判为渲染问题。

---

---

---


## 最终验真补充（2026-03-08 晚）

在按 `WTI_DEFSYSCTX` 重做后，问题并没有一次到位。后续通过把 Rust 中间量直接打进 `frontend.recv.native_v3.debug_coords`，最终确认了一个更细的语义细节：

1. `pkX` 在当前用户环境下可以直接视为 system-context screen X。
2. `pkY` 不能直接当成 Win32 top-down screen Y。
3. 当前驱动返回的 `pkY` 更接近“以 system region 底边为基准的 Y”，需要先转回 top-down screen Y，再做 `screen -> client -> css`。

用户真实环境中的一组关键对照：

1. DOM down：`client_y ≈ 435.33`，`screen_y ≈ 729.33`（CSS px）。
2. Rust trace：`raw_y = 1465`，`sys_org_y = 0`，`sys_ext_y = 2560`。
3. 若直接把 `raw_y` 当 screen Y，则会得到明显偏上的 client Y，笔迹落点与 DOM 相差约 200+ CSS px。
4. 按 `screen_y = sys_org_y + abs(sys_ext_y) - (raw_y - sys_org_y)` 还原后：
   1. `screen_y ≈ 1095`（physical px）
   2. 减去 `client_origin_screen_y ≈ 441` 得到 `client_y_physical ≈ 654`
   3. 再按 `144 DPI / 96` 缩回 CSS，得到 `client_y_css ≈ 436`
   4. 与 DOM `client_y ≈ 435.33` 基本一致

这说明最终正确链路不是“看 `sys_ext_y` 的符号决定是否翻转”，而是：

1. **先承认 WinTab system-context 的 Y 语义与 Win32 top-down screen Y 不同。**
2. **对 Y 使用 `sys_org_y + abs(sys_ext_y) - (raw_y - sys_org_y)` 还原到 top-down screen。**
3. **X 轴是否需要翻转只与 `sys_ext_x` 是否为负有关；Y 轴不能套同一套条件判断。**
4. **完成真正的 screen 坐标还原后，再做 `MapWindowPoints(HWND(0), hwnd, ...)` 与 DPI 缩放。**

## 新的经验沉淀

1. `WTI_DEFSYSCTX` 虽然给的是 system pixel contract，但不能继续默认 `pkX/pkY` 与 Win32 `screen x/y` 在轴方向上完全同构。
2. 对 WinTab 多屏问题，`debug_coords` 这种“原始值 + 每一步中间量”的 trace 非常关键；只看最终 `x_px/y_px` 很容易把翻转位置判断错。
3. 如果“窗口一移动，偏差就跟着变”，优先怀疑是把错误的 screen 坐标送进了 `screen -> client`，而不是优先怀疑画布缩放。
4. `sys_ext` 的符号只能作为辅助线索，不能直接当作最终翻转规则；必须结合真实 trace 和 DOM 对照验算。
5. 坐标问题与 `native_down_without_seed / native_seq_rewind_recovery_fail` 是两条独立问题链，修坐标时不要把 session 绑定异常混进同一轮判断。

