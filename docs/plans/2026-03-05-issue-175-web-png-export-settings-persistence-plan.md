# Issue #175 详细实施计划：Web MVP 文件能力（PNG 导出 + 设置持久化）

**日期**：2026-03-05  
**状态**：Draft（待实现）  
**关联 Issue**：#175 / https://github.com/LiuYangArt/sutu/issues/175  
**上游依赖**：#174（Web 运行时适配层）  
**计划置信度**：0.90（高）

---

## 1. 直接结论（先回答怎么做）

本次 #175 采用“**Web 增量增强 + 桌面行为冻结**”策略：

1. Web 端补齐 PNG 导出闭环：优先 Browser Save Picker，失败时回退 Blob 下载。  
2. Web 端确认并固化设置持久化：`BaseDirectory.AppConfig/settings.json` 在 Web 运行时映射到浏览器持久化存储（当前为 localStorage 命名空间）。  
3. 桌面端（Tauri）导出与设置逻辑保持原语义，不改 Rust、不改 `@tauri-apps/*` 行为映射。  
4. 增加自动化测试与手动冒烟，确保“Web 可用性增强”不影响本地包（桌面版）。

---

## 2. 背景与现状事实

## 2.1 来自 Issue #175 的需求

1. Web 下实现 PNG 导出（Save Picker 优先，Blob 下载兜底）。  
2. Web 下实现设置持久化（localStorage / IndexedDB，至少覆盖核心设置）。  
3. 不可支持能力给出明确提示，不静默失败。  
4. 补充单测/冒烟验证。

## 2.2 当前代码现状（已核对）

1. `src/stores/settings.ts` 的持久化入口已经统一走：
   - `readTextFile('settings.json', { baseDir: BaseDirectory.AppConfig })`
   - `writeTextFile('settings.json', ... , { baseDir: BaseDirectory.AppConfig })`
2. `src/platform/adapter/web/index.ts` 已将 `AppConfig` 文本写入映射到 localStorage（`sutu.runtimefs:*` 前缀）。  
3. `src/components/QuickExportPanel/QuickExportPanel.tsx` 已支持图片编码与 `writeFile(outputPath, bytes)`。  
4. Web `writeFile` 当前在“无 `baseDir`”场景直接走 Blob 下载；Save Picker 语义尚未优先落地。  
5. 桌面端适配器 `src/platform/adapter/tauri/index.ts` 为 Tauri 真实文件系统行为，当前稳定。

结论：#175 不是“从 0 到 1”，而是“**把已有能力补成可交付闭环**”。

---

## 3. 关键约束（冻结）

## 3.1 不可破坏约束（必须满足）

1. 不影响桌面包行为：
   - Tauri 导出流程保持可选路径 + 真实文件写入。
   - `settings.json` 桌面存储位置与字段结构不变。
2. 不修改 Rust 输入链路、不触碰 GPU 主绘画链路。  
3. 不引入新并行运行时分发路径（继续使用统一 adapter 路径）。  
4. 所有新增用户可见文案必须补齐 `en-US` 与 `zh-CN` i18n key。

## 3.2 Web 沙盒现实约束（产品需接受）

1. 浏览器内网页**不能像桌面应用那样**在固定系统路径静默读写 `settings.json`。  
2. Web 端可用持久化方式是：
   - localStorage（简单、同步、容量较小）  
   - IndexedDB（容量更大、异步、结构化）  
   - OPFS（浏览器私有文件系统，仍属于站点沙盒）  
3. 若要写入用户可见本地文件，只能通过用户授权交互（如 Save Picker / 下载）。

---

## 4. 方案对比（含效果/用途）

## 方案 A：仅 localStorage（最小改动）

**效果/用途**：最快达到“刷新不丢设置”的 MVP 验收。  
**优点**：实现快、与现状兼容、风险最低。  
**缺点**：容量和可维护性有限；未来配置变大时迁移成本上升。

## 方案 B：localStorage 继续兜底 + IndexedDB 主存（推荐）

**效果/用途**：短期不阻塞上线，同时为后续更多配置/缓存留空间。  
**优点**：扩展性更好；可逐步迁移，不破坏当前用户数据。  
**缺点**：实现复杂度略高，需要迁移逻辑和额外测试。

## 方案 C：基于 Save Picker 的“设置 JSON 外置文件”

**效果/用途**：更接近桌面“看得见的文件”体验。  
**优点**：用户可自行管理设置文件。  
**缺点**：每次需授权或维护 handle；跨浏览器兼容性与交互心智成本较高，不适合 MVP 主路径。

**推荐**：本 issue 先落地 A（确保闭环），文档预留到 B 的演进钩子；C 作为后续可选增强，不阻塞 #175 关单。

---

## 5. 实施范围（按文件与职责）

## 5.1 Web PNG 导出

1. `src/platform/adapter/web/index.ts`
   - 增强 `dialog.save`：在支持 `showSaveFilePicker` 的浏览器优先触发保存选择；不支持时返回兼容结果。  
   - 保持 `fs.writeFile` 的 Blob 下载兜底语义。  
2. `src/components/QuickExportPanel/QuickExportPanel.tsx`
   - 在 Web runtime 下调整导出交互：避免“路径像桌面绝对路径”的误导。  
   - 明确导出结果提示（保存成功 / 已触发下载 / 用户取消）。  
   - 保留 Tauri 现有路径/打开目录体验，不做行为回退。  
3. `src/utils/quickExport.ts`（仅必要时）
   - 如需新增文件名规范化逻辑，保持与现有扩展名替换工具一致。

## 5.2 设置持久化

1. `src/stores/settings.ts`
   - 保持 `AppConfig/settings.json` 契约不变。  
   - 如发现 Web 首次加载/保存时序问题，仅修复 Web 侧适配，不改业务字段结构。  
2. `src/platform/adapter/web/index.ts`
   - 明确 `AppConfig` 文本存储命名空间和异常兜底行为。  
   - 保证刷新后可读回（至少核心设置：语言、Quick Export、关键开关项）。

## 5.3 文案与可解释性

1. `src/locales/en-US.json`  
2. `src/locales/zh-CN.json`
   - 新增 Web 特定提示 key（例如“浏览器环境不支持此能力”“已触发下载”）。

---

## 6. 分阶段任务拆解（可直接执行）

## 阶段 0：基线冻结（0.5 天）

1. 记录当前 Tauri 导出与设置行为，作为回归基线。  
2. 补充 #175 验收清单（Web 可用 + Desktop 不回退）。

**完成定义**：
1. 基线清单可复现。  
2. 明确“不能影响本地包”的判定标准。

## 阶段 1：Web 导出能力补齐（0.5~1 天）

1. 导出链路实现“Picker 优先 + 下载兜底”。  
2. Web UI/Toast 文案修正，避免路径语义误导。  
3. 桌面逻辑不改动（或仅无行为变化的重构）。

**完成定义**：
1. Chromium 支持 Picker 时可保存 PNG。  
2. 不支持 Picker 时可下载 PNG。  
3. Tauri 导出行为与基线一致。

## 阶段 2：设置持久化验收加固（0.5 天）

1. 验证并修复 Web 刷新后设置恢复。  
2. 重点覆盖 `quickExport`、`general.language` 等核心项。  
3. 异常路径有可见提示，不崩溃。

**完成定义**：
1. Web 改设置 → 刷新 → 设置保留。  
2. Desktop `settings.json` 仍按原位置写入、原格式可读。

## 阶段 3：测试与门禁（0.5 天）

1. 增加/更新单测（adapter + settings + quick export 关键分支）。  
2. 增加 Web 冒烟步骤文档。  
3. 跑 `pnpm check:all` 或拆分检查命令。

**完成定义**：
1. 新增测试覆盖核心回归点。  
2. 本地检查通过，且无 Desktop 回退。

---

## 7. 验证策略（自动化 + 手测）

## 7.1 自动化（建议最少集合）

1. `src/stores/__tests__/settings.test.ts`
   - 覆盖 Web `AppConfig/settings.json` 读写与刷新重载。  
2. 新增 `src/platform/adapter/web/*.test.ts`（若当前无该类测试）
   - 覆盖 `dialog.save` 的 Picker 与 fallback 分支。  
3. `src/utils/quickExport.test.ts`
   - 覆盖导出文件名/扩展名逻辑边界。

## 7.2 手动验证（Web）

1. 修改设置（语言、Quick Export 参数）并刷新。  
   - 预期：设置仍存在。  
2. 导出 PNG（支持 Picker 浏览器）。  
   - 预期：弹出保存位置选择并成功写出。  
3. 导出 PNG（禁用/不支持 Picker 场景）。  
   - 预期：自动触发下载，文件可打开。  
4. 触发不可支持能力（如 reveal/openPath）。  
   - 预期：明确提示，不崩溃。

## 7.3 手动验证（Desktop/Tauri）

1. 打开 Quick Export，选路径并导出。  
   - 预期：真实写文件成功，路径语义不变。  
2. 修改设置并重启。  
   - 预期：`settings.json` 行为与改动前一致。

---

## 8. 风险与回滚

1. **风险：Web 导出交互改动影响 Desktop UI 逻辑**  
   - 应对：运行时分支只在 adapter 或 Web 专属分支处理；Desktop 路径冻结。  
2. **风险：浏览器差异导致 Picker 行为不一致**  
   - 应对：始终保留 Blob 下载兜底，不把 Picker 作为唯一路径。  
3. **风险：存储配额/隐私模式导致写入失败**  
   - 应对：捕获异常并提示；保证应用继续可用。  
4. **回滚策略**  
   - 若 Web 新逻辑异常，先回滚 Web 专属导出增强，保留原有 Blob 下载路径；Desktop 不需回滚。

---

## 9. 完成定义（DoD）

满足以下全部条件即可关闭 #175：

1. Web 可导出 PNG（Picker 优先，下载兜底）。  
2. Web 核心设置刷新后可保留。  
3. 不支持能力具备明确提示。  
4. 桌面导出与设置功能无行为回退。  
5. 对应测试与冒烟记录齐全。

---

## 10. 后续演进（不阻塞 #175）

1. 将 Web `AppConfig` 持久化从 localStorage 演进到 IndexedDB（保留 localStorage 迁移层）。  
2. 增加“导出/导入设置 JSON”显式用户操作能力（非静默写入）。  
3. 如需跨设备同步，再评估云端配置同步，不与本期混做。

