# Web 画布 IndexedDB 持久化详细计划

**日期**：2026-03-07  
**状态**：Draft（待排期）  
**关联 Issue**：#198 / https://github.com/LiuYangArt/sutu/issues/198  
**计划置信度**：0.89（高）

---

## 1. 直接结论（先回答怎么做）

本需求采用“**Web 草稿持久化**”方案，而不是机械复用桌面端“打开上次文件”语义：

1. Web 端新增一套 **IndexedDB 草稿仓库**，专门保存最近一次可恢复的画布快照。  
2. 保存内容复用现有 `ProjectDataV2`，不再新造一套平行格式。  
3. Web 端启动时，在 `openLastFileOnStartup` 开关为开启时，尝试从 IndexedDB 恢复最近草稿。  
4. Web 端不再只依赖“每 N 分钟自动保存”，而是增加 **短延迟 debounce checkpoint + 原有 interval 兜底**，避免用户刷新网页前刚画完却还没落盘。  
5. 设置文案和状态提示需要区分桌面端“打开上次文件”和 Web 端“恢复上次草稿”，避免误导用户。  

这条路线的核心价值是：**刷新网页、重新打开同一站点后，用户能回到最近一次已持久化的画布状态**；同时不改 Rust、不碰 GPU 主链路、不引入并行文件格式。

---

## 2. 背景与现状事实

## 2.1 用户需求

当前 Web 版在页面刷新或重新打开后，画布内容会丢失。用户期望打开设置中的“启动时打开上次文件”后，Web 端也能保留上次画布内容。

## 2.2 当前代码现状（已核对）

1. `src/stores/file.ts`
   - `runAutoSaveTick()` 在 Web 运行时直接返回，说明 Web 端当前没有文档自动保存。
   - `restoreOnStartup()` 在 Web 运行时直接返回 `false`，说明 Web 端当前没有启动恢复。
   - `buildProjectDataSnapshotV2()` 已可构建完整项目快照，包含图层 PNG bytes。
   - `loadProjectDataIntoDocument()` 已可把 `ProjectDataV2` 回灌到 Zustand 和画布渲染层。
2. `src/platform/adapter/web/index.ts`
   - `BaseDirectory.AppConfig` 文本写入会映射到 localStorage，适合存设置与轻量 session 文本。
   - 二进制 `writeFile()` 在 Web 下无 `baseDir` 时只会走下载，不会跨刷新持久化。
3. `src/stores/webBrushLibraryPersistence.ts`
   - 已有完整的 IndexedDB 仓库样板，包括 schema、meta、origin 校验、quota 错误分类与 `navigator.storage.persist()` 调用。
4. `src/App.tsx`
   - 启动后统一调用 `restoreOnStartup()`。
   - 自动保存定时器由 `autosaveIntervalMinutes` 驱动，具备可复用调度入口。
5. `src/components/SettingsPanel/index.tsx`
   - 当前仍展示“启动时打开上次文件”开关，但在 Web 端实际上不会生效，产品语义与实现不一致。

结论：这个需求不是从零开始，而是“**已有快照构建与恢复能力，但 Web 持久化和启动恢复被显式关闭**”。

---

## 3. 目标、非目标与冻结边界

## 3.1 本期目标

1. Web 端支持将当前画布保存为浏览器本地草稿，并在下次打开同一站点时自动恢复。  
2. 恢复过程复用当前 `ProjectDataV2 -> loadProjectDataIntoDocument()` 链路。  
3. 在容量不足、数据损坏、origin 改变等情况下，给出明确可理解的状态反馈。  
4. 保持桌面端现有“自动保存 / 打开上次文件”语义不变。  
5. 补齐 Web 单测与手动验证口径。

## 3.2 非目标（本期明确不做）

1. 不支持多文档历史列表，只保留最近一份活动草稿。  
2. 不支持跨浏览器、跨设备、跨 origin 同步。  
3. 不把草稿直接写回用户真实本地文件路径。  
4. 不在本期引入 File System Access handle 持久化作为主方案。  
5. 不做“每一步历史都可恢复”的版本时间轴，只做最近一次可恢复快照。  

## 3.3 不可破坏约束

1. 不修改 Rust 文件 I/O 或输入链路。  
2. 不改变 GPU-first 实时绘画主链路，只在落盘时复用已有导出能力。  
3. 不引入平行的 Web-only 项目文件格式。  
4. 新增用户可见文案必须补齐 `en-US` 与 `zh-CN`。  

---

## 4. 方案对比（含效果/用途）

## 方案 A：localStorage 直接存草稿

**效果/用途**：实现最快，理论上能快速达成“刷新后还在”。

**优点**：

1. 与当前 settings 持久化路径一致，实现门槛最低。  
2. 不需要额外 IndexedDB schema。  

**缺点**：

1. 容量太小，不适合保存多图层 PNG bytes。  
2. 同步 API，阻塞风险高。  
3. 大画布下极易失败，无法作为稳定主方案。  

**结论**：不采用，只适合极轻量元信息。

## 方案 B：IndexedDB 存当前草稿快照（推荐）

**效果/用途**：在浏览器沙盒内稳定保存最近草稿，支持刷新/重开恢复。

**优点**：

1. 容量和二进制支持明显优于 localStorage。  
2. 能复用现有 brush library 的仓库模式与错误分类。  
3. 与 Web 平台约束一致，不依赖特定浏览器的文件句柄能力。  

**缺点**：

1. 需要定义 schema、恢复状态和配额降级策略。  
2. 启动恢复与自动保存时序要谨慎设计。  

**结论**：本次采用。

## 方案 C：File System Access handle 持久化

**效果/用途**：更接近“继续编辑上次本地文件”。

**优点**：

1. 语义最接近桌面“打开上次文件”。  
2. 潜在上可以直接覆盖用户选择过的文件。  

**缺点**：

1. 浏览器兼容性与权限模型复杂。  
2. 用户需要显式授权；丢句柄、撤权、跨浏览器兼容都麻烦。  
3. 不适合作为 Web MVP 的主链路。  

**结论**：列为后续增强，不进本期。

---

## 5. 推荐方案：Web 草稿仓库（IndexedDB）

## 5.1 产品语义冻结

本期必须明确区分两个概念：

1. **桌面端**：`openLastFileOnStartup` 继续表示“打开上次真实文件 / 自动保存临时文件”。  
2. **Web 端**：同一开关在行为上解释为“恢复上次 Web 草稿”。  

为了减少 UI 改动，本期可以先保留同一个设置字段，但文案和说明必须补充 Web 语义，避免用户以为网页能自动重新获得上次的本地文件路径权限。

推荐后续文案方向：

- 桌面：`Open last file on startup`
- Web：`Restore last web draft on startup`

若本期 UI 层不拆分，也至少需要在设置页或恢复提示中把“浏览器草稿”讲清楚。

## 5.2 数据模型

### 5.2.1 数据库命名

- DB 名称：`sutu-web-canvas-drafts`
- 版本：`1`

### 5.2.2 Object Stores

1. `meta`
   - 只存一条记录，key 固定为 `current`
2. `drafts`
   - 只存一条活动草稿，key 固定为 `current`

### 5.2.3 `meta` 建议字段

```ts
interface WebCanvasDraftMeta {
  schemaVersion: number;
  lastSavedOrigin: string;
  lastSavedAt: number | null;
  lastRestoredAt: number | null;
  persistRequested: boolean;
  persistGranted: boolean | null;
  lastSaveErrorCode: 'quota-exceeded' | 'open-failed' | 'origin-mismatch' | 'corrupt-data' | null;
}
```

### 5.2.4 `drafts` 建议字段

```ts
interface PersistedWebCanvasDraftRecord {
  id: 'current';
  snapshot: ProjectDataV2;
  sourceName: string | null;
  fileFormatHint: 'ora' | 'psd' | null;
  updatedAt: number;
  width: number;
  height: number;
  dpi: number;
  layerCount: number;
}
```

说明：

1. `snapshot` 直接存 `ProjectDataV2`，首版不强制编码成 ORA bytes。  
2. 二进制字段统一在写入前标准化为 `Uint8Array`，避免混杂 `number[] / ArrayBuffer`。  
3. `sourceName` 仅用于 UI 提示，例如“已恢复上次草稿：untitled.ora”。  

## 5.3 为什么首版直接存 `ProjectDataV2`

1. 当前系统已经有“构建 `ProjectDataV2`”和“从 `ProjectDataV2` 恢复”的闭环。  
2. 直接存快照避免再引入一层 ORA 编码/解码开销与新的 worker API。  
3. 对本期目标“刷新后恢复最近画布”来说，`ProjectDataV2` 已经足够稳定。  
4. 若未来出现明显配额压力，再演进到“存 ORA blob + 最小 meta”也更容易，因为恢复入口已经先统一了。  

---

## 6. 保存策略设计

## 6.1 触发策略

本期不建议只复用当前“每 N 分钟自动保存”语义，因为它无法满足用户刚画完就刷新网页的场景。推荐采用“双轨策略”：

1. **Web 短延迟 checkpoint**：文档变脏后 debounce 保存一次。  
2. **原有 interval 兜底**：保留分钟级定时器，作为长会话补救。  

推荐参数：

1. debounce 延迟：`2000ms ~ 5000ms` 之间，默认先取 `3000ms`。  
2. 节流上限：连续绘画时，至少间隔 `15s ~ 30s` 再允许下一次完整草稿落盘，避免大画布频繁快照。  

## 6.2 具体保存时机

1. `isDirty` 从 `false -> true` 后，启动 Web 草稿 debounce。  
2. debounce 到时若：
   - 当前未在 `isSaving / isLoading`
   - 文档仍然 dirty
   - 距上次成功保存已超过最小间隔
   则构建快照并写入 IndexedDB。  
3. 原有 `runAutoSaveTick()` 在 Web 下不再直接 return，而是转为执行同一条草稿保存逻辑。  
4. `visibilitychange` / `pagehide` 可做 best-effort 触发，但不能当成唯一时机。  

## 6.3 保存成功后的状态

1. 不把文档错误地标记为“已导出到真实文件”。  
2. 仅更新“Web 草稿已落盘”的内部状态。  
3. 若用户从未手动保存过文件，恢复后仍应是 `untitled` 语义，不应伪装成真实文件路径。  

## 6.4 保存失败的处理原则

1. 绝不影响当前画布继续绘制。  
2. 需要记录失败原因并在 UI 中给出可理解提示。  
3. quota exceeded 时，提示必须明确说明“浏览器存储空间不足，刷新后可能丢失最近修改”。  
4. 若 IndexedDB 打不开或数据结构损坏，不可静默吞掉。  

---

## 7. 启动恢复策略设计

## 7.1 启动恢复入口

继续复用 `src/App.tsx` 中统一的 `restoreOnStartup()` 调用点，不额外引入平行 boot path。

## 7.2 Web 恢复流程

1. 读取 `openLastFileOnStartup`。若关闭，则直接跳过。  
2. 检查运行时是否为 `web`。  
3. 打开 IndexedDB，读取 `meta`。  
4. 若 `lastSavedOrigin` 与当前 `window.location.origin` 不一致：
   - 返回明确的 `origin-mismatch` 状态；
   - 不伪装成普通“空草稿”。  
5. 读取 `drafts.current`。  
6. 校验 `snapshot` 结构；若损坏则返回 `corrupt-data`。  
7. 调用现有 `loadProjectDataIntoDocument()` 将草稿回灌到 document store 与 canvas。  
8. 成功后更新 `meta.lastRestoredAt`。  

## 7.3 恢复后的文档语义

1. 若草稿原本没有真实文件路径，则恢复后继续保持 `filePath = null`。  
2. 若草稿来自曾经打开的 Web 文件名，也只把文件名当展示信息，不当成真实文件句柄。  
3. 恢复后文档默认视为“未导出到真实文件的当前草稿”，而不是“已经重新打开一个本地文件”。  

## 7.4 恢复失败口径

必须区分：

1. `empty`：没有可恢复草稿，正常静默进入空白文档。  
2. `origin-mismatch`：提示“当前网页地址与上次保存地址不同，浏览器把它们当成不同存储空间”。  
3. `corrupt-data`：提示“浏览器中的草稿数据损坏，可清除 Web 草稿后重试”。  
4. `open-failed` / `quota-exceeded`：提示持久化未完成，刷新可能丢失。  

---

## 8. 模块设计与建议改动文件

## 8.1 新增模块

推荐新增：

- `src/stores/webCanvasDraftPersistence.ts`

职责：

1. 打开数据库 / schema 升级  
2. 读写 `meta` 与 `drafts`  
3. 规范化 `ProjectDataV2` 中的 binary payload  
4. 统一错误分类与 storage estimate 采集  
5. 尝试 `navigator.storage.persist()`  

建议复用 `webBrushLibraryPersistence.ts` 的模式，包括：

1. issue code 设计  
2. `currentOrigin` 记录  
3. `persistRequested / persistGranted`  
4. `quota` 与 `usage` 观测  

## 8.2 需要改动的现有文件

1. `src/stores/file.ts`
   - 补充 Web 草稿保存/恢复分支
   - 让 `runAutoSaveTick()` 和 `restoreOnStartup()` 在 Web 下真正接入仓库
2. `src/App.tsx`
   - 如有必要，补充 Web dirty checkpoint 调度入口
3. `src/components/SettingsPanel/index.tsx`
   - 调整说明文案或为 Web 增加提示
4. `src/locales/en-US.json`
5. `src/locales/zh-CN.json`
   - 新增恢复成功/失败/容量不足等提示 key
6. `src/stores/__tests__/file.autosave.test.ts`
   - 补充 Web 分支测试
7. `src/stores/__tests__/...`
   - 为新仓库增加 IndexedDB 单测

---

## 9. 分阶段实施计划

## 阶段 0：语义冻结与仓库边界（0.5 天）

**目标**：把产品语义和技术边界说清，防止实现时来回摇摆。

**任务**：

1. 冻结 Web 语义为“恢复上次 Web 草稿”。  
2. 冻结首版仅支持“单活动草稿”。  
3. 冻结 schema v1 和错误分类集合。  
4. 冻结成功 / 空 / 损坏 / origin mismatch / 容量不足的 UI 口径。  

**完成定义**：

1. 计划文档评审通过。  
2. issue 创建并附带验收标准。  

## 阶段 1：IndexedDB 仓库落地（1 天）

**目标**：先把浏览器草稿仓库独立做好，不把业务逻辑塞进 file store。

**任务**：

1. 新增 `webCanvasDraftPersistence.ts`。  
2. 实现 schema v1：`meta` + `drafts`。  
3. 实现 `persistDraft(snapshot, meta)`。  
4. 实现 `loadDraft()`。  
5. 实现 `clearDraft()` 与错误分类。  
6. 加入 `navigator.storage.estimate()` / `persist()`。  

**完成定义**：

1. 仓库层单测通过。  
2. 能在测试中写入、读取、校验 origin mismatch 与 corrupt-data。  

## 阶段 2：接入 file store（1 天）

**目标**：用最小改动让现有保存/恢复主链复用新仓库。

**任务**：

1. 在 `file.ts` 中新增 Web 草稿保存 helper。  
2. 让 `runAutoSaveTick()` 在 Web 下调用草稿保存，而不是直接 return。  
3. 让 `restoreOnStartup()` 在 Web 下从仓库读取并恢复。  
4. 明确恢复后 `filePath/fileFormat/isDirty` 语义。  

**完成定义**：

1. 手动刷新页面后可恢复最近草稿。  
2. 桌面端现有恢复链路行为不变。  

## 阶段 3：加入 Web 专用 checkpoint 调度（0.5 ~ 1 天）

**目标**：解决“刚画完就刷新但 interval 还没到”的真实用户场景。

**任务**：

1. 监听文档 dirty 变化或相关编辑事件。  
2. 增加 debounce + 节流策略。  
3. `pagehide/visibilitychange` 补 best-effort flush。  
4. 防止与显式保存、打开文件、恢复流程并发打架。  

**完成定义**：

1. 连续画笔操作后停止几秒，能看到草稿已更新。  
2. 快速刷新页面时，最近修改大概率可恢复。  

## 阶段 4：UI 与 i18n（0.5 天）

**目标**：把能力做成用户能理解、能判断状态的产品体验。

**任务**：

1. 增加“恢复上次草稿”“草稿保存失败”“浏览器存储空间不足”等文案。  
2. 视现有 UI 容器，选择 toast / banner / status hint。  
3. Web 与桌面共用设置项时，补充解释文本或运行时差异提示。  

**完成定义**：

1. 用户能知道现在恢复的是浏览器草稿，不是本地文件路径。  
2. 用户能区分“没有草稿”和“草稿损坏/无法读取”。  

## 阶段 5：测试与验收（0.5 ~ 1 天）

**目标**：把主要失败路径都覆盖，不留“看起来能用”的假阳性。

**任务**：

1. 单测：仓库层正常写读。  
2. 单测：origin mismatch。  
3. 单测：损坏数据恢复失败。  
4. 单测：quota exceeded。  
5. 单测：`restoreOnStartup()` 的 Web 分支。  
6. 手动冒烟：
   - 新建画布 → 画几笔 → 等待 checkpoint → 刷新 → 内容恢复
   - 同站点关闭标签页再打开 → 内容恢复
   - 清空站点数据 → 不恢复且提示合理
   - 改用不同 preview 域名 → 给出 origin mismatch 说明

**完成定义**：

1. 关键单测通过。  
2. Web 手动回归口径可复现。  

---

## 10. 验收标准（Issue 可直接复用）

1. Web 端在同一浏览器、同一 origin 下，刷新页面后可恢复最近一次已保存草稿。  
2. Web 端在重新打开同一站点后，若设置开启，可恢复最近一次已保存草稿。  
3. 草稿恢复走现有 `ProjectDataV2` 恢复链路，图层内容、尺寸、DPI 与基本文档状态正确。  
4. Web 端至少具备 debounce checkpoint，不再只依赖分钟级 interval。  
5. 容量不足、损坏数据、origin mismatch 都有明确错误口径。  
6. 桌面端自动保存与启动恢复行为无回归。  
7. 新增 i18n key 在 `en-US` 与 `zh-CN` 中同步存在。  

---

## 11. 风险与缓解

## 风险 1：大画布导致 IndexedDB 占用过高

**影响**：保存失败、恢复不稳定。  
**缓解**：

1. 记录 `usage/quota`。  
2. 明确 quota exceeded 提示。  
3. 首版只保留一份活动草稿，避免历史累积。  

## 风险 2：频繁构建快照影响交互流畅度

**影响**：保存瞬间可能卡顿。  
**缓解**：

1. debounce + 节流。  
2. 尽量在空闲时机执行。  
3. 先以单活动草稿上线，观察大画布表现。  

## 风险 3：用户误以为已经“保存到真实文件”

**影响**：产品认知错误。  
**缓解**：

1. 明确使用“草稿 / draft”语义。  
2. 恢复后若 `filePath = null`，继续保持 untitled 状态。  

## 风险 4：不同 preview 域名互相看不到草稿

**影响**：用户误判为恢复失败。  
**缓解**：

1. 存 `lastSavedOrigin`。  
2. 对 origin mismatch 单独提示，不混入 generic error。  

---

## 12. 后续可选增强（不阻塞本期）

1. 改为存 ORA blob，以减轻结构化对象带来的序列化负担。  
2. 支持多草稿列表与最近项目。  
3. 持久化 File System Access handle，支持“继续编辑上次授权文件”。  
4. 引入草稿大小统计与清理入口。  

---

## 13. 下一步建议

1. 先以本计划创建 feature issue，并冻结验收标准。  
2. 实施时优先完成仓库层和 `file.ts` 接入，不要一上来改 UI。  
3. 完成基础恢复后，再决定是否需要拆分设置文案为 Web / Desktop 两套。  
