# 2026-03-06 Web ABR Import Parity Regression Chain

## 背景

- 时间：2026-03-06
- 场景：#185 Web ABR Brush Library IndexedDB 持久化落地后，Web 端开始支持导入后刷新恢复。
- 用户反馈链路：
  - Web 能持久化，但部分 dual brush 没有正确关联 secondary brush tip。
  - Web 导入后的笔刷数量、顺序与 desktop 不一致。
  - 一度出现 `NaN`、无缩略图、`0 tips`、`invalid brush library snapshot`。
  - 中间还出现过 Vite 开发时 wasm 模块加载失败。

## 影响

- Web ABR 导入结果与 desktop 不一致，直接破坏“桌面调参数，Web 同步复用”的目标。
- 用户会看到：
  - dual brush 面板选中的 secondary tip 错误或丢失；
  - 笔刷库顺序漂移；
  - 部分缓存状态下笔刷库显示异常；
  - 开发阶段甚至无法正常加载 wasm 导入模块。

## 回归链条

这次不是一个点坏，而是多层问题叠加：

1. Web 早期仍在前端自己拼 Brush Library 导入结果
2. wasm bridge 在 `#[serde(flatten)]` 导出链路上丢字段
3. Web 持久化恢复需要兼容已经写坏的旧 snapshot
4. Web 在“导入成功之后、持久化之前”又自行重建 group 顺序并裁掉 dual brush secondary tip

最后用户看到的“顺序不对 + dual brush 不对”实际上是第 4 层造成的，但如果前面几层不先清掉，会持续误导定位。

## 根因拆解

### 1. 共享导入逻辑没有第一时间成为唯一事实来源

- 初期 Web 侧仍保留了自己拼 `BrushLibrarySnapshot` 的路径。
- 这意味着 desktop 与 web 即使都解析同一份 ABR，也可能在：
  - tip/preset 去重
  - group 组织
  - dual brush secondary tip remap
  上各自漂移。

为什么容易误判：

- 表面现象像“某个 dual brush 映射规则漏了”。
- 实际上只要 Web 仍自己重建导入结果，就算当前补对了一个 case，后续桌面调导入参数时还会再次分叉。

修复：

- 收口到共享 Rust 导入/合并逻辑，Web 通过 wasm 调用同一套 merge 结果。

### 2. wasm 导出 `BrushLibrarySnapshot` 时，`#[serde(flatten)]` 结果在 JS 侧变成空对象

- `BrushLibraryPreset` / `BrushTipResource` 在 Rust 中通过 `#[serde(flatten)]` 把 `preset` / `tip` 展平。
- 纯 Rust / desktop 路径没问题，但 wasm bridge 直接序列化整个 library snapshot 时，`snapshot.presets[i]` 与 `snapshot.tips[i]` 一度导成了 `{}`。
- 前端随后读到：
  - `preset.id === undefined`
  - `preset.diameter === undefined`
  - `hasTexture === undefined`
  于是出现：
  - 缩略图 `NaN`
  - React key 警告
  - 误删全部 tip，最终显示 `0 tips`

修复：

- wasm bridge 不再把 library snapshot 整体直接交给 `serde_wasm_bindgen`。
- 改为在 wasm 层手工组装 JS 对象，显式写入 `tipId/group/source/contentHash`。

### 3. 旧坏数据已经进了 IndexedDB，单修 bridge 不足以恢复现场

- 在 bridge 出错期间，Web 端已经把坏 snapshot 写进 IndexedDB。
- 如果只修新导入，不修恢复路径，用户刷新后仍会加载旧坏数据。

修复：

- 前端新增 snapshot coercion：
  - 兼容 `{ preset: {...} }` / `{ tip: {...} }` 嵌套结构
  - 兼容 `preset_ids`
- 读取 IndexedDB 和 legacy payload 时统一做修复。

### 4. 真正导致“顺序不对 + Sampled Brush 3 12 dual brush 失效”的主因：Web 提交层篡改了共享导入结果

这是本次最关键的根因。

#### 4.1 组内顺序漂移

- 共享 Rust 导入结果里的 `groups[].presetIds` 本来就是一套有效顺序。
- 但 Web 在 `commitWebSnapshotAndPersist()` 里调用资源裁剪时，直接丢掉导入结果自带的 group 顺序，再按 `snapshot.presets` 重建 groups。
- 由于 `snapshot.presets` 是另一套排序视图，重建后组内顺序就和 desktop 不一致。

证据：

- 同一份 `liuyang_paintbrushes.abr`：
  - raw import group 顺序前 12 个笔刷是 `喷枪 纹理4`、`喷枪 杂点4`、`Soft Round 500 1` ...
  - Web 旧逻辑“重建后”的顺序会变成另一套。

修复：

- Web 改为 `reconcileGroups()`：
  - 先保留导入结果已有的 `group.presetIds`
  - 只在本地 rename/delete/move 后补齐必要校正
  - 不再用 `snapshot.presets` 盲目重建导入顺序

#### 4.2 dual brush secondary tip 被误删

- Web 资源裁剪旧逻辑只把“主 tip”视为有效引用。
- 但像 `Sampled Brush 3 12` 这类笔刷，它的 secondary tip 只被 `dualBrushSettings.brushId` 引用，不是任何 preset 的 primary tip。
- 裁剪阶段因此把 secondary tip 当作孤儿资源删除。

证据：

- `Sampled Brush 3 12` 的 dual tip 是 `411bc9f4-da9c-11d5-9f6a-950ef01d77ae`
- 它不属于任何 primary tip 引用集合，但属于 dual brush 引用集合

修复：

- Web 资源引用统计将 `dualBrushSettings.brushId` 纳入有效 tip 引用。

### 5. wasm 产物目标选错会造成完全不同层级的假故障

- 中途一度将 wasm 生成成了 `bundler` 目标。
- 当前 Vite 配置不支持那条 ESM wasm 加载路径，于是开发时直接报：
  - `ESM integration proposal for Wasm is not supported currently`

为什么危险：

- 这类错误发生在模块加载阶段，和 ABR 导入逻辑完全无关。
- 如果没先分层定位，很容易把“导入逻辑 bug”和“构建产物目标不匹配”混为一谈。

修复：

- wasm 绑定改回 `web` 目标，和现有 Vite 加载方式对齐。

## 为什么这次容易反复走偏

1. 症状跨层

- UI 症状是 dual brush 错和顺序错；
- 真正问题分布在：
  - wasm bridge
  - persisted cache
  - Web 提交层资源裁剪

2. 合成测试不够，真实 ABR case 更关键

- 纯构造数据可以证明“映射机制存在”，但不能证明 `liuyang_paintbrushes.abr` 这种真实资产上的顺序与 secondary tip 引用仍然正确。

3. “共享 Rust 已统一”会带来错误安全感

- 即使导入逻辑共享了，只要 Web 后处理还在改 snapshot，最终结果仍然能与 desktop 分叉。

## 最终修复策略

1. Web 与 desktop 共用同一套 Rust ABR 导入/merge 逻辑
2. wasm bridge 手工导出 library snapshot，绕开 `flatten` 导出问题
3. Web 恢复链路对旧坏 snapshot 做 coercion
4. Web 提交层不再重建导入组顺序
5. Web 资源裁剪把 dual brush secondary tip 也计入引用集合
6. 用真实文件 `abr/liuyang_paintbrushes.abr` 做定向诊断

## 经验沉淀

1. “共享导入逻辑”不够，必须连“最终 snapshot 语义”一起共享

- 只共享 parse / merge，不约束后处理，Web 仍可能在最后一步改坏结果。

2. Web-only 后处理必须遵守一条硬规则

- 不得改变共享导入结果的顺序语义与引用语义。
- 可以补齐本地资源、做持久化、做错误映射，但不能偷偷重建分组或裁掉跨字段引用资源。

3. dual brush 资源引用不能只看 primary tip

- 任何 brush library 资源裁剪都必须把：
  - primary tip
  - dual brush secondary tip
  - texture pattern
  一起视为引用集合。

4. wasm bridge 不能想当然信任 `serde(flatten)` 的跨边界行为

- Rust 内部结构能正常 roundtrip，不代表 wasm JS 边界也一样安全。
- 复杂 flatten 结构应优先有真实 JS shape 回归测试。

5. 真实资产回归比纯合成测试更能暴露一致性问题

- 类似 `Sampled Brush 3 12` 这种 case 必须进入回归样本库。

## 后续 guardrail

1. 为 Web Brush Library 提交层保持回归测试

- 组内顺序持久化后不得漂移
- dual brush secondary tip 不得因资源裁剪丢失

2. 为 wasm bridge 保持真实资产回归

- 至少验证：
  - preset/tip 不是空对象
  - `tipId` / `dualBrushSettings.brushId` 字段存在

3. 今后桌面导入参数调整时，验证口径固定为同一份真实 ABR 的 desktop/web 对比

- 数量
- group 顺序
- 指定 dual brush case

4. 当用户反馈“Web 与 desktop 不一致”时，优先检查三层

- wasm bridge shape 是否正确
- persisted cache 是否带旧坏数据
- Web 后处理是否修改了共享 snapshot 语义
