# 实施计划 - Web 端 Cloudflare Pages MVP 部署（最小可绘画）

## 1. 目标与范围

### 1.1 目标

在**不追求桌面全功能等价**的前提下，用最短路径把 Sutu 部署到 Cloudflare Pages，并提供可在线验证的基础绘画能力。

### 1.2 本期（MVP）必须可用

- 打开网页即可进入画布。
- 可用鼠标/触控笔（PointerEvent）进行基础绘制（Brush/Eraser）。
- 基础画布交互可用（缩放/平移/图层基础操作，以当前前端已有能力为准）。
- 至少支持一种“可带走结果”的导出方式（建议优先 PNG 下载）。
- 可以在 Cloudflare Pages 公开访问。

### 1.3 本期明确不做

- 原生后端能力（WinTab/MacNative、Tauri IPC 命令、桌面窗口管理）。
- PSD 导入/导出。
- 完整桌面文件系统体验（AppConfig、原生文件路径、recent files 全等行为）。

> 优先级约束：**导入笔刷（ABR）优先于 PSD I/O**。  
> 即：Web 端要继续增强时，先做“可导入并使用笔刷”，再做“PSD 打开/保存”。

---

## 2. 分阶段路线

## 阶段 A：最快上线（Cloudflare Pages 可访问）

**目标**：先把站点跑起来，确认核心渲染与基础交互在浏览器可工作。  
**交付**：一个可公开访问的 Web 预览地址。

### 关键动作

1. 增加 Web 专用构建与部署说明（不触发 `tauri build`）。
2. 配置 Cloudflare Pages：
   - Build command：`pnpm build:dev`
   - Build output directory：`dist`
3. 增加最小运行时标识（例如 `VITE_RUNTIME_TARGET=web`），用于后续分流。
4. 先不改复杂功能，只保证页面可加载、可进入画布、可进行最基本绘制。

### 验收标准

- 从 `main`（或指定分支）触发 Pages 构建成功。
- 页面首屏可加载，无阻塞性白屏报错。
- 手动画线可见，连续绘制不崩溃。

### 手动验证步骤（给测试同学/你自己）

1. 打开 Cloudflare Pages 地址，等待首屏加载完成。  
   **预期**：出现主画布 UI，而不是空白页/报错页。
2. 选择画笔，按住左键或笔尖连续画线 10 秒。  
   **预期**：线条连续、无明显断裂，界面不冻结。
3. 切换橡皮擦擦除一段轨迹。  
   **预期**：可擦除，交互正常。
4. 尝试缩放/平移画布。  
   **预期**：画布变换可用，不出现整页卡死。

---

## 阶段 B：Web 运行时兼容层（把“能跑”变成“可用”）

**目标**：把现有 `@tauri-apps/*` 依赖从业务逻辑中抽离，建立 Web/Tauri 双运行时适配。  
**交付**：统一 `platform adapter`，Web 下不再直接触发不可用的 Tauri 能力。

### 关键动作

1. 抽象统一能力接口（建议覆盖）：
   - 文件对话框（open/save）
   - 文件读写（文本/二进制）
   - 路径与临时文件语义
   - 命令调用（invoke）门面
2. Tauri 实现：保持现有行为。
3. Web 实现：
   - 使用 `showOpenFilePicker`/`<input type="file">` 读取文件；
   - 使用 `showSaveFilePicker` 或 Blob 下载兜底保存；
   - 设置与会话状态落到 `localStorage/IndexedDB`。
4. UI 上对“未支持能力”给出明确提示，而不是静默失败。

### 验收标准

- Web 端主流程不因 Tauri API 缺失而抛未捕获异常。
- 设置项修改后刷新页面仍可保留（至少基础设置）。
- 导出按钮在 Web 下可得到下载文件（先 PNG）。

---

## 阶段 C：优先增强 - Web 端笔刷导入（ABR）

**目标**：在 Web 端提供可用的 ABR 导入与笔刷应用能力。  
**优先级**：高于 PSD。

### 关键动作

1. 明确 ABR 解析路径：
   - 方案 1：复用现有 Rust 解析核心到 WASM；
   - 方案 2：Web 端引入/实现 TS 解析（短期快，长期一致性风险更高）。
2. 接入当前 Brush Library 数据模型，保证导入后可选中并绘制。
3. 对不支持的 ABR 属性进行降级策略与提示。

### 验收标准

- 可在 Web 上传 `.abr` 文件并成功导入至少一组可见预设。
- 选择导入预设后，画布绘制效果发生对应变化。
- 对不兼容笔刷给出“可理解的失败原因”。

---

## 阶段 D：后续增强 - Web 端 PSD 导入/导出

**目标**：补齐 PSD 互通能力，作为后续阶段，不阻塞 MVP 上线。  
**优先级**：低于 ABR 导入。

### 关键动作

1. 评估 Rust→WASM 复用与纯 TS 实现的成本/一致性。
2. 先做“可打开基础 PSD”再做“可导出 PSD”。
3. 明确图层、混合模式、缩略图、元数据等支持矩阵。

### 验收标准

- 最小 PSD 样例可打开并渲染主要图层。
- 导出 PSD 在至少一个外部工具（PS/Krita）可重新打开。

---

## 3. 里程碑与优先级（从高到低）

1. **P0**：Cloudflare Pages 首次可访问 + 基础绘制可用（阶段 A）。
2. **P1**：Web 运行时适配层，消除 Tauri 直连崩溃点（阶段 B）。
3. **P2**：Web 端 ABR 导入（阶段 C）。
4. **P3**：Web 端 PSD I/O（阶段 D）。

---

## 4. 风险与应对

- **风险 1：WebGPU/浏览器差异导致表现不稳定**  
  应对：先锁定 Chromium 最新版作为 MVP 基线，Safari/Firefox 延后适配。

- **风险 2：Tauri API 分散调用导致改造面大**  
  应对：先集中封装 adapter，再逐模块迁移，避免“到处打补丁”。

- **风险 3：ABR/PSD 解析跨端一致性难保证**  
  应对：优先评估 Rust Core 到 WASM 的复用路径，减少双实现偏差。

---

## 5. 对应 GitHub Issue 拆分（按执行顺序）

1. Web MVP：Cloudflare Pages 首次部署与可用性验收  
   GitHub: #173 / https://github.com/LiuYangArt/sutu/issues/173
2. Web 运行时适配层：抽离 Tauri 依赖并提供 Web fallback  
   GitHub: #174 / https://github.com/LiuYangArt/sutu/issues/174
3. Web MVP 文件能力：导出 PNG + 基础设置持久化（localStorage/IndexedDB）  
   GitHub: #175 / https://github.com/LiuYangArt/sutu/issues/175
4. Web ABR 导入：笔刷库接入与降级提示（优先于 PSD）  
   GitHub: #176 / https://github.com/LiuYangArt/sutu/issues/176
5. Web PSD I/O：导入导出能力与支持矩阵（后置）  
   GitHub: #177 / https://github.com/LiuYangArt/sutu/issues/177
6. Web 回归测试：MVP 场景冒烟与跨浏览器基线  
   GitHub: #178 / https://github.com/LiuYangArt/sutu/issues/178

---

## 6. 退出条件（本计划完成定义）

满足以下条件即可认定“Web MVP 阶段完成”：

- Cloudflare Pages 线上地址稳定可访问；
- 基础绘画（画笔/橡皮）可连续使用；
- 有至少一种可用导出路径（PNG）；
- 关键流程无阻塞性错误；
- ABR 与 PSD 进入独立增量 issue 排期（ABR 在前，PSD 在后）。
