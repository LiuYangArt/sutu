# Free Transform GPU B1 全链路回归复盘（2026-02-22）

**日期**：2026-02-22  
**状态**：已止血（B1 可用）；B2 按防坑方案推进  
**关联文档**：  
- `docs/postmortem/2026-02-22-free-transform-gpu-dark-fringe-regression.md`  
- `docs/postmortem/2026-02-22-free-transform-move-cross-tool-floating-session-regression.md`  
- `docs/plans/2026-02-22-free-transform-gpu-path-implementation-plan.md`

## 背景

本轮目标是把 Free Transform 非 warp 链路切到 GPU（preview + commit）。  
上线过程中不是单点故障，而是连续出现了“编译错误 -> 资源校验错误 -> 预览生命周期错误 -> 视觉回归”的链式问题，导致反复手测与返工。

这份文档记录整条故障链，避免 B2 再重复踩坑。

## 故障链时间线（按出现顺序）

## 1) WGSL 解析失败，GPU 路径未真正启动

**现象**：

1. Console 报 `Error while parsing WGSL`，并指向 `tile_origin` 行附近。  
2. 后续连带出现 `Invalid ShaderModule` / `CreateRenderPipeline` 失败。  

**根因**：

1. `tileTransformComposite.wgsl` 在变更中出现语法结构不一致（struct/绑定定义解析失败）。  
2. shader module 无法创建，transform pipeline 实际不可用。  

**修复**：

1. 修正 WGSL 结构与绑定定义；重新建立可编译 pipeline。  
2. 增加 shader 结构测试断言，避免后续重构时再引入同类错误。  

---

## 2) 目标纹理 usage 不满足，运行期校验失败

**现象**：

1. Console 报 `Destination texture needs to have CopyDst and RenderAttachment usage`。  
2. GPU 分支被频繁中断，预览路径不稳定。  

**根因**：

1. transform 合成/回写链路中的目标纹理 usage 组合与实际操作不匹配。  
2. 编码器路径要求 `CopyDst + RenderAttachment`，但纹理声明不完整。  

**修复**：

1. 对目标纹理与中间纹理 usage 做统一收口，确保满足 render/copy 的最小闭包。  
2. 保留诊断日志，便于后续快速定位 usage 类错误。  

---

## 3) 预览“拖拽时可见、松手后变空”，并伴随残影/原图回显

**现象**：

1. `Ctrl/Cmd+T` 后静止态内容消失；拖拽中能看到预览，松手后再次消失。  
2. 有时会出现“控制框内空白 + 原图残留 + Confirm 后才重新出现”的组合问题。  
3. 用户日志里可见 `renderGpuFrame:while-transform-preview-active` 后很快出现 `clearGpuTransformPreview`。  

**根因**（基于诊断事件与修复结果）：

1. preview 清理条件过宽，非终止阶段也可能触发 `clearGpuTransformPreview`。  
2. transform preview 与 move-preview/restore 分支的时序未完全解耦，导致松手后可见态被误清。  

**修复**：

1. 冻结 preview 生命周期：`clearGpuTransformPreview` 仅允许在 `commit/cancel/exit` 等显式结束事件触发。  
2. 补充生命周期诊断事件，手测时可直接筛查“谁触发了 clear”。  

---

## 4) GPU 路径命中不稳定，出现“某些手势卡顿像 CPU”

**现象**：

1. 用户体感出现“角点/边点某些操作很卡，像在走 CPU”。  
2. 诊断事件中存在 GPU 决策与 fallback 交替，需要人工筛查。  

**根因**：

1. B1 初期门禁条件、预览状态与 fallback 条件耦合较紧，导致部分手势路径不能稳定走同一渲染链路。  
2. 自动化覆盖不足，缺少“连续拖拽 + 松手静止 + 再拖拽”的状态机级验证。  

**修复**：

1. 增加 GPU 诊断 API 与事件筛查流程，明确识别 `fallback` 与 `cpu-path-with-transform-preview`。  
2. 在计划中新增 B2.0 防坑前置：先补状态机测试，再做功能扩展。  

---

## 5) 提交后重叠区域出现 dark fringe（暗边）

**现象**：

1. 变换提交后，重叠边界出现明显深色轮廓线。  

**根因**：

1. transform shader 采用 straight-alpha 双线性采样与混合。  
2. 透明 texel 的颜色泄漏进入插值，导致边缘被拉暗。  

**修复**：

1. 改为 premultiplied 采样/合成（`sample_bilinear_premul` + `source_over_premul`）。  
2. 移除 transform pass 冗余 sampler 绑定，避免绑定契约漂移。  

详细见：`docs/postmortem/2026-02-22-free-transform-gpu-dark-fringe-regression.md`

---

## 为什么会“修了一个又冒一个”

1. 早期以“单点补丁”推进，而不是先冻结状态机不变量。  
2. 自动化主要覆盖分支命中，没覆盖真实交互时序（进入、拖拽、松手、切层、confirm）。  
3. 缺少统一诊断口径，导致每次都要人工从大量 console 噪声中找线索。  

## 本轮沉淀的硬约束（B2 必须遵守）

1. preview 生命周期约束：非终止阶段禁止 clear。  
2. 共享会话真值约束：commit 后只能基于 `afterImage + selectionAfter.mask` 重建。  
3. alpha 语义约束：warp 路径继续使用 premul，不得回退 straight-alpha。  
4. 合同约束：`base/sourceCanvas` 已挖空语义下，禁止二次 `destination-out`。  
5. 绑定契约约束：WGSL binding 与 TS bindGroupLayout 必须一一对应。  

## 测试与诊断改进清单

1. 自动化新增状态机用例：进入 -> 拖拽 -> 松手 -> 再拖拽 -> 提交，断言内容全程可见。  
2. 自动化新增视觉回归用例：高饱和背景重叠提交后无 dark fringe。  
3. 自动化新增跨工具用例：`Transform -> Move` 连拖 2 次，不允许二次挖空。  
4. 手测固定抓取以下快照：  
   - `window.__gpuTransformPipelineV1Metrics?.()`  
   - `window.__gpuTransformDiagSnapshot?.()`  
   - `window.__gpuTransformDiagEvents?.().slice(-200)`  
5. 定向筛查关键事件：`clearGpuTransformPreview`、`fallback`、`cpu-path-with-transform-preview`。

## 结论

这轮真正的问题不是“某一个 bug”，而是 GPU FreeTransform 状态机在上线初期缺少“可证明正确”的约束。  
B2 必须先完成防坑前置（测试 + 诊断 + 不变量），再做 warp 功能扩展，否则高概率重复本轮返工路径。

