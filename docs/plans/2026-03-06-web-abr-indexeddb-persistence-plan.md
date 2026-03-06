# Web ABR IndexedDB 持久化实施计划（仅网页端）

**日期**：2026-03-06  
**状态**：Draft（待实现）  
**关联上游**：`docs/plans/2026-03-05-issue-176-web-abr-import-plan.md`  
**适用范围**：`dev-frontend` / Cloudflare Pages / 纯 Web runtime  
**计划置信度**：0.90（高）

---

## 1. 直接结论

网页端 ABR 持久化应改为 **IndexedDB 专用存储**，不再复用当前映射到 `localStorage` 的 Web runtime FS，也**不保留长期 fallback**。

原因很直接：

1. `dev-frontend` 是纯 Web runtime，刷新后只能依赖浏览器持久化层恢复。
2. ABR 文件通常较大，导入结果不仅有预设元数据，还包含 tip 灰度纹理、pattern RGBA 数据，`localStorage` 容量和序列化成本都不适合。
3. 当前 Web 端要解决的是“导入大 ABR 后刷新仍能恢复”，核心矛盾是**大体积二进制资源的稳定持久化**，而不是通用文本配置存储。

结论：**Web ABR 资源走 IndexedDB，桌面端现有 Brush Library / Tauri 持久化链路完全不动。**

---

## 2. 目标与非目标

### 2.1 目标

1. 纯网页端导入 ABR 后，刷新页面仍可恢复 Brush Library、tip 纹理、pattern 资源。
2. 大型 ABR 在 Web 端持久化时不再受 `localStorage` 容量和字符串化开销限制。
3. Web 端恢复结果继续复用现有 Brush Library UI 和 `applyPresetToToolStore`，不引入第二套应用逻辑。
4. 桌面端功能、命令语义、数据目录、现有回归行为完全不受影响。
5. 用户在 Web 端必须能明确知道“当前是否已持久化成功”“为什么可能丢失”“恢复失败时具体失败在哪里”。

### 2.2 非目标

1. 不改桌面端 Brush Library 存储结构。
2. 不把 Web 全局 runtime FS 升级为 IndexedDB；本期只处理 **ABR/Brush Library 专用资源**。
3. 不引入服务端存储。
4. 不新增长期 fallback 到 `localStorage`。

---

## 3. 方案评估

### 3.1 方案 A：继续沿用 localStorage / Web runtime FS（不选）

**效果/用途**：实现最省事，只改现有 Web 适配层。  
**问题**：

1. 大型 ABR 很容易碰到容量上限。
2. 二进制必须转字符串，写入体积膨胀明显，恢复时也要完整反序列化。
3. 失败模式不稳，通常是在导入成功后、刷新恢复失败时才暴露，最伤用户体验。

### 3.2 方案 B：Web ABR 专用 IndexedDB 存储（推荐）

**效果/用途**：为 Web ABR 导入结果建立独立的二进制资源库，刷新时按快照恢复。  
**优点**：

1. 原生适合结构化大对象和二进制 payload。
2. 可以把“元数据”和“资源大块”拆表存储，便于增量写入与版本迁移。
3. 改动边界清晰，只影响 Web ABR，不污染桌面端和通用 runtime FS。

**代价**：

1. 需要新增一套 Web 侧持久化仓库层和升级/迁移策略。
2. 需要补异步初始化与 quota/写入失败测试。

### 3.3 方案 C：OPFS / File System Access 专用存储（本期不选）

**效果/用途**：未来可进一步优化超大资源文件化存储。  
**不选原因**：

1. 跨浏览器稳定性和接入复杂度不如 IndexedDB。
2. 当前目标是先把 Web ABR 刷新恢复做稳，IndexedDB 已足够解决核心问题。

**结论**：本期选 **方案 B**，不保留 A 作为长期 fallback。

---

## 4. 根因判断

当前问题不是“Brush Library 没有保存按钮”，而是 **Web 端把大体积 ABR 资源放进了不合适的持久化介质**。

在 `dev-frontend` 下：

1. 没有 Tauri 资源协议和本地文件系统兜底。
2. 刷新后只能依赖浏览器侧持久化。
3. ABR 导入结果的真正重量级内容是：
   - Brush Library snapshot（预设/分组/关联关系）
   - tip 灰度纹理
   - pattern RGBA payload
4. 这些数据一旦走字符串化存储，容量、写入耗时、恢复耗时和失败行为都会迅速恶化。

所以根因是 **存储介质选型错误**，不是单纯少一条 restore 调用。

---

## 5. 设计方案

### 5.0 先决约束：IndexedDB 不是绝对持久

本期虽然切换到 IndexedDB，但计划文档必须明确以下事实，避免后续 UI 做出“已永久保存”的误导性承诺：

1. IndexedDB 是 **按 origin 隔离** 的存储；`http://localhost:1420` 与 `http://localhost:1421` 不是同一个库。  
2. IndexedDB 默认仍属于浏览器的 **best-effort storage**；用户清站点数据、无痕模式结束、浏览器存储回收、配额不足等情况都可能导致数据丢失。  
3. 这意味着“刷新恢复”可以承诺，“绝不会丢”不能承诺。  
4. 因此实现中必须同时具备：
   - `navigator.storage.estimate()` 的剩余空间预估
   - `navigator.storage.persist()` 的持久化请求
   - Quota/恢复失败时的显式错误提示
   - 对 origin 变更导致“旧库不可见”的明确说明

这不是可选增强，而是 Web 端 ABR 持久化的基础交付要求。

### 5.1 存储边界

新增一个仅网页端使用的 ABR 持久化仓库，例如：

- `src/web/abrPersistence/indexedDb.ts`
- `src/web/abrPersistence/types.ts`
- `src/web/abrPersistence/repository.ts`

该仓库只服务以下数据：

1. Brush Library snapshot
2. tip texture binary
3. pattern payload binary
4. Web 端 schema version / import timestamp / source metadata

桌面端不 import 这套模块。

### 5.2 IndexedDB 数据模型

建议使用单 DB、多 object store：

1. `meta`
   - key: fixed key（如 `library`）
   - value: schema version、snapshot revision、lastUpdatedAt
2. `snapshots`
   - key: snapshot id 或 fixed key
   - value: presets / tips / groups / pattern metadata / selected ids
3. `tipTextures`
   - key: texture id
   - value: `{ id, width, height, grayBytes }`
4. `patterns`
   - key: pattern id
   - value: `{ id, name, width, height, mode, rgbaBytes }`

设计原则：

1. snapshot 与大块 binary 分离，避免每次修改都重写整包。
2. 二进制直接存 `Uint8Array` / `ArrayBuffer`，不做 base64。
3. 只保留当前 Brush Library 所需对象，不做历史版本归档。

### 5.3 写入策略

Web ABR 导入成功后：

1. 先完成运行时注册，保证本次导入立即可用。
2. 再把导入结果拆成 snapshot / tipTextures / patterns 三类写入 IndexedDB。
3. 写入使用单次事务提交，避免“snapshot 已写、纹理未写”的半完成状态。
4. 若写入失败：
   - 本次导入仍视为成功；
   - UI 给出明确提示：“本次导入可用，但未成功保存到浏览器，刷新后可能丢失”；
   - 若能识别为配额不足，错误文案要直接指出“浏览器可用存储空间不足”；
   - 不影响桌面端路径。
5. 写入前后增加容量相关观测：
   - 导入前读取 `navigator.storage.estimate()`，记录 `usage/quota`
   - 写入成功后刷新一次观测值，用于日志与调试
6. 在可用环境中尝试 `navigator.storage.persist()`：
   - 成功时，只作为“更稳定”的内部状态，不对用户承诺“永久保存”
   - 失败时，不阻断导入，但需要保留状态，供提示文案判断

### 5.4 恢复策略

Web 启动时：

1. `brushLibrary.loadLibrary()` 检测当前 runtime 为 `web`。
2. 先进入显式的“恢复中”状态，而不是直接把空数组渲染成“没有笔刷”。
3. 从 IndexedDB 读取 snapshot。
4. 批量恢复 tipTextures 到 `registerBrushTextureGray`。
5. 批量恢复 patterns 到 `patternManager.registerPattern` 和 `useToolStore().setPatterns(...)`。
6. 最后再提交 Brush Library snapshot 到 Zustand store。
7. 若恢复失败：
   - 结束 loading 状态
   - 不允许静默回退成“空库且无提示”
   - 必须展示清晰错误，至少包含：
     - 失败阶段：打开数据库 / 读快照 / 读纹理 / 读 pattern
     - 建议动作：重新导入、清空损坏缓存、检查浏览器是否清理过站点数据
8. 若检测到当前 origin 与最近一次成功持久化记录的 origin 不一致：
   - 不把它伪装成“恢复失败”
   - 明确提示“当前网页地址与上次保存地址不同，浏览器将其视为不同存储空间”

恢复顺序必须固定为“资源先恢复，再提交可见列表”，否则会出现列表先出现但纹理资源还没准备好的空壳状态。

### 5.5 清理与覆盖策略

本期采用 **单活动库覆盖模型**：

1. 新一轮导入完成后，IndexedDB 中只保留当前 Brush Library 实际引用的数据。
2. 删除 preset/group 后，按引用计数或重建索引清理孤儿 tip/pattern。
3. 暂不做多库切换，也不做“按源文件增量卸载”。

这样最符合当前需求，复杂度最低。

### 5.6 用户提示与错误文案规则

本期必须冻结 UI 层行为，防止后续实现为了“界面不闪”而把错误吞掉：

1. **恢复中**
   - 文案必须表达“正在从浏览器恢复笔刷库”
   - 不允许直接显示“No Brushes/暂无笔刷”
2. **写入失败**
   - 文案必须表达“本次导入已成功，但未保存到浏览器；刷新后可能丢失”
   - 如果能判断为存储不足，要明确写“浏览器可用存储空间不足”
3. **恢复失败**
   - 文案必须表达“浏览器中的笔刷库读取失败”
   - 不允许只显示空状态，不允许用 loading skeleton 长时间覆盖后无结论
   - 需要提供可执行动作，例如“重新导入”“清空 Web 笔刷缓存后重试”
4. **可能丢失的原因说明**
   - 浏览器清除了本站数据
   - 当前为无痕/隐私模式
   - 浏览器回收了 best-effort storage
   - 可用存储空间不足，未完成写入
   - 当前网页地址（origin）与上次保存时不同
5. 所有这类提示都必须走可见 UI 通道，不能只打 console。

---

## 6. 实施阶段

### 阶段 0：边界冻结（0.5 天）

**目标**：把桌面端与 Web 端职责完全切开。  
**任务**：

1. 冻结“仅网页端可改”的模块边界。
2. 定义 IndexedDB schema v1 和对象结构。
3. 选定至少 2 个 ABR 样本：
   - 中型样本
   - 大型样本（用户当前会失败/不稳定的那类）
4. 冻结用户提示语义：
   - 恢复中
   - 写入失败但本次可用
   - 恢复失败
   - origin 不一致

**完成定义**：

1. schema 文档冻结；
2. 样本集与验收口径冻结；
3. 错误提示口径冻结。

### 阶段 1：仓库层落地（1 天）

**目标**：先把 IndexedDB 读写能力做成独立仓库。  
**任务**：

1. 新增 Web ABR IndexedDB repository。
2. 支持 DB 初始化、版本升级、整库覆盖写入、整库读取、清理。
3. 支持容量观测与持久化请求状态记录：
   - `navigator.storage.estimate()`
   - `navigator.storage.persist()`
4. 补仓库层单测：空库、正常写读、版本不兼容、部分 store 缺失、配额失败错误映射。

**完成定义**：

1. 仓库层不依赖 Brush UI 即可独立验证；
2. 二进制 tip/pattern 能完整 roundtrip。

### 阶段 2：接入 Brush Library（1 天）

**目标**：导入成功后真正持久化，刷新后真正恢复。  
**任务**：

1. `brushLibrary.loadLibrary()` 的 Web 路径改为 IndexedDB restore。
2. Web 导入完成后的持久化提交改走 repository。
3. 删除/重命名/分组变更后同步更新 snapshot。
4. 接入显式 loading / error / warning 状态，避免空库误导。

**完成定义**：

1. 刷新后 Brush Library 恢复；
2. 纹理笔刷与 pattern 依然可用；
3. 出错时用户能看到明确提示而不是空白/空库；
4. 桌面端链路零改动。

### 阶段 3：失败边界与性能收口（0.5~1 天）

**目标**：让失败行为可控。  
**任务**：

1. 加 quota/事务失败提示。
2. 加“恢复中”状态，避免空白面板误导用户。
3. 加 origin 漂移检测与提示。
4. 对大型 ABR 补一次导入耗时与刷新恢复耗时观测。
5. 验证常见丢失原因提示是否完整可懂。

**完成定义**：

1. 写入失败会提示，但不会误判成导入失败；
2. 刷新恢复不会无提示地展示空库；
3. 用户能看懂“为什么可能会丢”而不是只看到技术异常词。

---

## 7. 验证方案

### 7.1 自动化验证

1. Repository 单测：
   - 空库读取返回空
   - 写入后可恢复 snapshot/tip/pattern
   - schema version 升级时可安全失效或迁移
   - Quota/事务异常会转成可展示错误
2. Store 集成测试：
   - Web 导入后写入 IndexedDB
   - 模拟刷新后 `loadLibrary()` 恢复
   - 删除 preset 后孤儿资源不再恢复
   - 恢复阶段失败时不会渲染成“空库无提示”
   - origin 不一致时给出说明性提示
3. 既有 Web ABR 导入测试保持通过

### 7.2 手动验证

1. `dev-frontend` 启动 Web 端。
2. 导入一个大型 ABR。
3. 确认 Brush Library 出现导入分组和缩略图。
4. 直接刷新页面。
5. 确认：
   - 分组和笔刷仍在
   - 纹理笔刷能画
   - pattern 相关参数不丢
6. 再关闭浏览器标签页、重新打开页面重复验证一次。
7. 手动验证两类异常提示：
   - 模拟删除站点数据/切换无痕模式后重新打开页面
   - 模拟更换 `localhost` 端口后打开页面
   **预期**：都能看到清晰原因说明，而不是只显示空库。

---

## 8. 风险与应对

1. **风险：IndexedDB 初始化是异步，启动阶段可能先看到空库**
   - 应对：Brush Library 在 Web 启动阶段显式进入 `isLoading`，等待 restore 完成后再渲染最终状态。

2. **风险：大型 ABR 一次性写入事务过大**
   - 应对：schema 仍保持拆表，必要时按 store 分批事务，但外层以“全部成功后提交 meta revision”为准。

3. **风险：旧 localStorage 试验性数据造成混淆**
   - 应对：本期明确切断旧 Web ABR 持久化路径，不再从旧路径读恢复。

4. **风险：Web 端模块误被桌面端引用**
   - 应对：把 Web repository 放在显式 `web` 目录，入口只从 `getRuntimeAdapterKind() === 'web'` 分支加载。

5. **风险：用户把 origin 漂移误解成“数据丢失/程序坏了”**
   - 应对：在错误提示中明确写出“当前地址与上次保存地址不同，浏览器将其视为不同站点存储”。

6. **风险：为了避免界面闪烁而吞掉恢复错误**
   - 应对：把“错误必须可见”写入验收标准；禁止用永久 loading 或空状态覆盖异常。

---

## 9. 完成定义（DoD）

满足以下条件才算完成：

1. 纯网页端导入大型 ABR 后，刷新页面仍可恢复。
2. 恢复后不只是列表存在，纹理笔刷和 pattern 也可实际绘制。
3. 桌面端 ABR 导入、Brush Library、现有持久化行为无回归。
4. Web 端不再依赖 `localStorage` 存储 ABR 大资源。
5. 自动化测试覆盖 IndexedDB roundtrip 与启动恢复主链路。
6. 用户能在 UI 中明确看到以下信息：
   - 正在恢复
   - 写入失败但本次可用
   - 恢复失败及原因
   - 可能丢失的主要原因

---

## 10. 任务清单

1. 定义 IndexedDB schema v1。
2. 新增 Web ABR repository 与类型定义。
3. 接入 Web 导入后的持久化写入。
4. 接入 Web 启动时的恢复流程。
5. 清理旧 Web ABR `localStorage` 读取逻辑。
6. 接入 `navigator.storage.estimate()` 与 `navigator.storage.persist()`。
7. 补可见错误/警告文案与状态机。
8. 增加 repository / store / 手测验证。

---

## 11. 当前判断

这项改动是必要的，而且优先级高于继续修补 `localStorage` 路径。  
对你的场景而言，**IndexedDB 不是“更稳一点”的优化项，而是正确的存储层选择**。
