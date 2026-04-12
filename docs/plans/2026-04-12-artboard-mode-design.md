# Artboard 模式详细设计文档

> 日期：2026-04-12  
> 状态：Draft v1  
> 目标：为 Sutu 增加可落地的 `artboard` 模式，支持在一个无限编排画布中组织多个 canvas，并在 artboard 与现有单画布编辑器之间无缝切换。  
> 本文档只定义产品与技术方案，不代表本轮立即实现全部功能。

---

## 1. 背景与目标

当前 Sutu 的主工作流是“单画布编辑器”。用户一次只能打开和编辑一个 canvas。  
这对单张作品创作足够，但对以下场景支持不足：

- 同时探索多个构图、配色、风格方向
- 做同一项目下的多个画面版本对比
- 把多个 canvas 摆在一起整体审视
- 在总览和局部编辑之间快速来回切换

因此需要增加一个新的主工作模式：`artboard`。

`artboard` 的核心目标不是替代现有 canvas 编辑器，而是作为更上层的“编排与组织空间”：

- 用一个无限画布承载多个 canvas 的预览
- 允许对这些 canvas 做位置和缩放编排
- 保留它们各自独立的真实文档
- 允许从 artboard 进入任意 canvas 的编辑模式，再返回 artboard

一句话定义：

> `artboard` 是一个“多 canvas 编排空间”，不是一个把所有像素真正合并进同一个文档的新画布格式。

---

## 2. 用户价值

`artboard` 模式解决的核心问题有三类：

### 2.1 方案探索

用户可以快速创建多个 canvas 版本并摆在一起，比在单画布里开多个图层组更直观。  
每个 canvas 仍然是独立文档，适合做风格分支、构图草图、镜头备选。

### 2.2 大项目组织

用户可以把一个项目的多个画面、多个分镜、多个宣传物料同时放在一个 artboard 里管理。  
这让 Sutu 从“单图编辑器”升级为“轻量项目工作台”。

### 2.3 局部编辑与整体审视切换

artboard 提供项目全局视角；单个 canvas 编辑器负责精细绘制。  
两者之间要做到切换成本极低。

---

## 3. 范围定义

## 3.1 本期必须支持

- 新的主模式：`artboard-browse`
- 左上角菜单可新建 artboard
- artboard 显示多个 canvas item 的扁平预览
- item 可被选中、拖拽移动、等比缩放
- item 支持 snap / align to grid / width-height align
- 双击 item 进入该 canvas 的编辑模式
- 在 canvas 编辑模式里可返回 artboard
- artboard 自动保存
- Desktop 与 Web 都可用
- Web 默认采用浏览器内项目持久化
- Desktop 支持 `.sutuboard` 文件

## 3.2 本期明确不做

- 团队共享的一键打包方案
- artboard 内实时显示外部文件变化
- 多人协作
- artboard 内多选批量变换
- 非等比缩放
- 嵌套 artboard
- artboard 内直接绘画
- 真正的“所有子 canvas 合并导出成单一大文档”

---

## 4. 核心产品定义

## 4.1 模式定义

应用新增两种顶层模式：

- `canvas-edit`
- `artboard-browse`

两种模式的职责严格区分：

### `canvas-edit`

复用现有单画布编辑器，负责：

- 绘画
- 图层管理
- 颜色选择
- 选区 / 变换 / 历史
- 原有文件打开保存

### `artboard-browse`

新增编排空间，负责：

- 多 canvas 总览
- item 拖拽与缩放
- 对齐、吸附、整理
- 进入具体 canvas 编辑
- 恢复最近项目工作上下文

这两个模式之间关系是：

> artboard 是项目组织层，canvas-edit 是内容编辑层。

---

## 5. 交互模型

## 5.1 artboard 视觉结构

artboard 模式下界面结构如下：

1. 顶部：artboard 专属 toolbar
2. 中间：无限画布区域
3. 左侧：不显示工具栏
4. 右侧：不显示颜色面板和图层面板
5. 背景：复用当前 canvas background 颜色设置

这样可以明确告诉用户：此时不是在画图，而是在编排。

## 5.2 artboard toolbar

artboard toolbar 至少包含：

- `New Canvas`
- `Delete`
- `Edit Canvas`
- `Snap`
- `Grid`
- 当前缩放值

可选扩展按钮：

- `Import Canvas`
- `Import Image`
- `Export`

本期建议先把 `Import Canvas / Import Image / Export` 挂在左上角菜单中，避免 artboard toolbar 过重。

## 5.3 artboard 视口交互

视口操作遵循与当前 canvas 接近但不完全相同的规则：

- 鼠标滚轮：zoom
- 右键拖拽：pan
- `Ctrl + Alt + 左键拖拽`：zoom
- `Alt + Shift + 左键拖拽`：pan

原因：

- 这些操作必须不和“拖动 item”冲突
- 右键 pan 对于无限画布场景更直接

## 5.4 item 操作

### 单击

- 选中 item
- 显示选中框
- 显示右下角缩放 handle

### 双击

- 进入该 canvas 的编辑模式

### 拖拽

- 移动 item 的 `x/y`
- 拖动过程中计算 snap guides

### 缩放 handle

- 只允许等比缩放
- 修改 `transform.scale`
- 不修改真实 canvas 像素尺寸

## 5.5 canvas 尺寸变化对 artboard 的影响

当用户在 `canvas-edit` 中修改画布尺寸时，artboard 必须同步更新对应 item，但同步规则不能造成“布局突然乱跳”。

本方案将同步规则固定为：

1. `transform.scale` 保持不变
2. `documentSize.width / height / dpi` 更新为 canvas 的最新值
3. `preview` 强制重建
4. item 在 artboard 上的显示尺寸按“最新文档尺寸 × 原有 scale”重新计算

位置更新规则：

- 如果这次改尺寸发生在“从 artboard 进入的 canvas 编辑会话”中，并且当前 resize 操作带有明确 `anchor`，则 artboard 保持同一个锚点不动
- 这个锚点直接复用当前 canvas resize 的 anchor 语义，例如：
  - `top-left`：保持 item 左上角不变
  - `center`：保持 item 中心点不变
  - `bottom-right`：保持 item 右下角不变
- 如果拿不到 anchor 信息，例如：
  - 外部文件在 artboard 外部被改了尺寸
  - 旧版本数据没有记录 resize 上下文
  - 某些导入路径只知道新尺寸不知道 resize anchor

则统一采用保持 item 中心点不变作为回退规则。

这样做的原因是：

- `scale` 不变，用户对“这个 item 在 board 上被我放大了多少”的认知不会丢
- 优先复用 resize anchor，能让 canvas 内的尺寸调整和 artboard 中的几何响应保持同一语义
- 回退到“中心不变”可以减少外部文件被动更新时的空间跳变

---

## 6. 用户流程

## 6.1 新建 artboard

1. 用户点击左上角菜单 `New Artboard`
2. 应用切换到 `artboard-browse`
3. 创建一个空 artboard 文档
4. artboard 自动保存初始化状态

## 6.2 在 artboard 新建 canvas

1. 用户点击 `New Canvas`
2. 如果当前选中了某个 item，复用它的 `width / height / dpi`
3. 否则复用 `newFile.lastUsed`
4. 创建新的 canvas 文档
5. 将其加入当前 artboard
6. item 默认落在当前视口中心附近
7. 自动生成预览并保存

## 6.3 从 artboard 进入编辑

1. 用户双击某个 item
2. 应用记录当前 artboard 上下文：
   - 当前 board id
   - 当前选中 item id
   - 当前 viewport
3. 切换到 `canvas-edit`
4. 打开该 canvas 的真实文档
5. 顶部右上角显示 `Return to Artboard`

## 6.4 从编辑返回 artboard

1. 用户点击 `Return to Artboard`
2. 如果当前 canvas 有改动，先保存
3. 重建该 item 的 preview
4. 切回 `artboard-browse`
5. 恢复之前的 artboard viewport 和选中项

## 6.4.1 如果编辑期间修改了 canvas 尺寸

如果用户在 canvas 编辑器里执行了 `Canvas Size` 修改，则返回 artboard 时要额外做一次 item 几何同步：

1. 读取最新 canvas 的 `width / height / dpi`
2. 更新对应 `ArtboardItem.documentSize`
3. 根据本次 resize 的 `anchor` 重新计算 item 的 `transform.x / y`
4. 保持 `transform.scale` 不变
5. 重建 preview
6. 恢复到 artboard 原视口，不自动执行 zoom to fit

不自动缩放视口的原因是：

- 用户从 artboard 进入编辑再返回时，优先应该保留空间记忆
- 改画布尺寸只是 item 几何变化，不应顺带打断整个 board 的浏览上下文

如果后续发现某些极端尺寸变化会导致 item 完全跑出当前视口，可以在二期考虑增加“返回后轻量聚焦选中 item”的非强制辅助行为，但本期不做。

## 6.5 拖入图片

1. 用户将图片文件拖入 artboard
2. 对每张图片创建一个新的 canvas
3. 画布尺寸默认等于图片像素尺寸
4. 图片作为第一层内容导入
5. 自动加入 artboard 并放置在鼠标落点附近

---

## 7. 数据模型设计

## 7.1 顶层运行态

新增共享顶层模式：

```ts
export type AppMode = 'canvas-edit' | 'artboard-browse';
```

新增 artboard 运行态 store：

- 当前 app mode
- 当前 board
- 当前选中 item
- artboard viewport
- snap / grid 开关
- 从 artboard 进入编辑时的返回上下文

## 7.2 Artboard 文档结构

建议使用以下结构：

```ts
export type ArtboardRuntimeStorageKind = 'desktop-file' | 'web-managed';

export interface ArtboardDocumentV1 {
  version: 1;
  boardId: string;
  title: string;
  viewport: {
    scale: number;
    offsetX: number;
    offsetY: number;
  };
  storageKind: ArtboardRuntimeStorageKind;
  managedCanvasRoot?: string;
  previewRoot?: string;
  items: ArtboardItemV1[];
  lastOpenedItemId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ArtboardItemV1 {
  id: string;
  kind: 'canvas';
  name: string;
  source: {
    ownership: 'managed' | 'external';
    runtime: 'desktop-file' | 'web-managed' | 'web-imported-file';
    path?: string;
    webObjectId?: string;
    format: 'ora' | 'psd';
  };
  documentSize: {
    width: number;
    height: number;
    dpi: number;
  };
  transform: {
    x: number;
    y: number;
    scale: number;
  };
  preview: {
    cacheKey: string;
    width: number;
    height: number;
    updatedAtMs: number;
    sourceVersion: string | null;
  };
}
```

其中 `transform` 的语义固定为：

- `x / y`：item 在 artboard 坐标系中的左上角位置
- `scale`：item 的等比显示缩放，不等于真实 canvas 像素尺寸变化

因此当 canvas 真实尺寸变化时：

- `documentSize` 一定更新
- `scale` 默认不更新
- `x / y` 是否变化由 resize anchor 决定

## 7.3 设计原则

这个结构必须满足四个原则：

1. artboard 只保存编排信息和引用信息
2. 真正的 canvas 内容仍然保存在它自己的文档里
3. preview 是缓存，不是唯一真实数据源
4. desktop 与 web 共用同一 schema，但各自的 `source` 解释方式不同

---

## 8. 存储策略

## 8.1 Desktop 存储

Desktop 采用“主文件 + 托管目录”模式。

### 文件结构

假设主文件叫：

```text
ideas.sutuboard
```

则托管目录为：

```text
ideas.artboard/
  canvases/
    <item-id>.ora
  previews/
    <item-id>.png
```

### Desktop 规则

- artboard 内新建的 canvas：`managed`
- 外部 `.ora/.psd` 加入 artboard：`external`
- `external` item 只保存路径引用，不拥有源文件
- 删除 `managed` item 时可以删除托管文件
- 删除 `external` item 时绝不删除源文件

### 为什么不用 SQLite

Desktop 主 artboard 文件不用 SQLite，原因是：

- 本身不保存大块像素
- JSON 更容易调试和迁移
- 更适合“一个主文件 + 附属目录”的模型

现有 workspace checkpoint 的 SQLite 继续只承担恢复快照职责，不承担 artboard 主存储职责。

## 8.2 Web 存储

Web 端不能依赖真实文件路径和目录结构，因此默认采用浏览器内项目模型。

### IndexedDB 建议 stores

- `boards`
- `managedCanvases`
- `previews`
- `sessions`

本期不强制拆成很多 store，也可以先用较小集合实现：

- `boards`
- `objects`
- `sessions`

其中：

- `boards` 保存 artboard 文档
- `objects` 保存 web 托管 canvas 和 preview
- `sessions` 保存最近打开状态

### Web 规则

- 在 web 里，所谓“外部文件导入”本质上是一次导入操作
- 导入之后，它就变成浏览器内对象
- web 不保留桌面文件路径语义
- “Save” 优先表示“更新浏览器内项目”
- “Export” 才表示真正下载文件

### Web 导出

本期只要求：

- 能导出 `.sutuboard`
- 能把托管 canvas 作为多个文件分别下载

本期不做：

- 一个压缩包里完整装入 board + canvases

---

## 9. 打开 / 保存 / 恢复

## 9.1 Open

Open 入口需要支持：

- `.sutuboard`
- `.ora`
- `.psd`

解释规则：

### 打开 `.sutuboard`

- 进入 `artboard-browse`
- 加载 board 文档

### 打开 `.ora/.psd`

- 进入 `canvas-edit`
- 维持现有行为

## 9.2 Save

### Desktop

- 当前模式是 `canvas-edit`：维持现有 save
- 当前模式是 `artboard-browse`：保存 `.sutuboard`

### Web

- 当前模式是 `canvas-edit` 且来源是普通 web 草稿：维持现有 web 草稿逻辑
- 当前模式是 `artboard-browse`：保存到 IndexedDB

## 9.3 自动保存

### artboard 自动保存原则

- 布局变化后 debounce 保存
- 推荐 300ms - 500ms

### 自动保存触发项

- item 新增
- item 删除
- item 位置变化
- item scale 变化
- snap / grid 设置变化
- board title 变化

## 9.4 启动恢复

恢复优先级如下：

### Desktop

1. 若存在 artboard-linked 编辑会话，则恢复该会话
2. 否则若设置中记录最近 artboard，则打开该 artboard
3. 否则回退现有 `restoreOnStartup`

### Web

1. 若存在最近 web artboard，则恢复该 artboard
2. 否则回退现有 web canvas 草稿恢复

---

## 10. 预览策略

artboard 的性能关键在于：

> 只能显示 preview，不能把所有 canvas 的完整图层内容都实时加载进来。

## 10.1 preview 定义

preview 是某个 canvas 当前扁平结果的缓存图：

- Desktop：建议保存为 png 文件
- Web：建议保存为 blob / binary payload

## 10.2 preview 更新时机

- 新增 canvas 后
- 从 canvas 编辑模式返回 artboard 后
- 打开 board 时发现 source version 变化后
- canvas 尺寸发生变化后

## 10.3 source version

为避免无意义重建 preview，需要保存一个版本标记：

- Desktop：可使用文件 `mtime + size`
- Web：可使用对象内部 `updatedAt` 或 revision id

## 10.4 错误处理

如果 preview 更新失败：

- 不阻断 board 打开
- 保留旧 preview
- item 显示一个非阻塞错误标记

---

## 11. 对齐与吸附设计

## 11.1 支持的吸附类型

### 网格吸附

- 对齐到规则网格
- 默认开启

### item 边缘吸附

- 左边对左边
- 右边对右边
- 上边对上边
- 下边对下边

### 中心线吸附

- 水平中心对齐
- 垂直中心对齐

### 尺寸对齐

- 宽对宽
- 高对高

## 11.2 默认参数

- 网格步长：`64 artboard units`
- 吸附阈值：`8 screen px`

## 11.3 本期不做

- 旋转吸附
- 多选分布对齐
- 智能避让

---

## 12. App 壳层改造建议

当前 App 几乎默认等于“单画布编辑器”，因此 artboard 必须把壳层上移。

## 12.1 推荐壳层结构

```text
App
  └─ AppShell
      ├─ if mode === canvas-edit -> CanvasEditorShell
      └─ if mode === artboard-browse -> ArtboardWorkspace
```

其中：

### CanvasEditorShell

封装现有：

- `Toolbar`
- `Canvas`
- `LeftToolbar`
- `RightPanel`
- `PanelLayer`
- `ToastLayer`

### ArtboardWorkspace

新封装：

- `ArtboardToolbar`
- `ArtboardCanvas`
- `ArtboardGuidesOverlay`

## 12.2 返回按钮

`Return to Artboard` 不应该全局总是出现。  
它只在以下条件满足时显示：

- 当前模式是 `canvas-edit`
- 当前 canvas 是从某个 artboard item 进入的

---

## 13. 命令系统与快捷键

由于项目已经有统一命令系统，artboard 不能绕开它。

新增 context：

```ts
type CommandContext = 'global' | 'tool' | 'panel' | 'modal' | 'palette' | 'artboard';
```

建议新增命令：

- `file.newArtboard`
- `artboard.newCanvas`
- `artboard.deleteSelected`
- `artboard.editSelected`
- `artboard.returnToBoard`
- `artboard.toggleSnap`
- `artboard.toggleGrid`

快捷键是否首期暴露给用户可编辑，建议如下：

- `file.newArtboard`：`user`
- `artboard.newCanvas`：`user`
- `artboard.returnToBoard`：`user`
- `artboard.toggleSnap` / `toggleGrid`：可先内部固定，后续再开放

---

## 14. i18n 要求

新增用户可见文案必须同步补齐：

- `src/locales/en-US.json`
- `src/locales/zh-CN.json`

建议命名空间：

- `artboard.*`
- `toolbar.artboard.*`
- `commands.artboard.*`
- `menu.artboard.*`

禁止直接在 artboard 组件里写硬编码文本。

---

## 15. 错误状态与边界条件

## 15.1 Desktop 外部引用丢失

若 `.sutuboard` 中引用的外部文件已不存在：

- item 仍然显示占位卡片
- 显示 `missing` 状态
- 禁止进入编辑
- 后续可支持 `Relink`

## 15.2 Web 导入文件后刷新页面

导入后的对象已经进入浏览器内存储，因此刷新后仍可恢复。  
但它不再代表桌面磁盘上的原始文件。

## 15.3 删除托管 item

需要区分两种语义：

- 仅从 board 移除
- 连同托管内容一起删除

本期产品上可以简化为：

- 默认删除 item
- 对 `managed` item 增加确认提示，说明将删除托管内容

## 15.4 预览陈旧

如果 source version 变了但 preview 尚未重建：

- item 可先显示旧 preview
- 在空闲时重建
- 不阻塞用户继续工作

## 15.5 外部文件尺寸变化

如果某个 `external` item 对应的源文件在 artboard 外部被修改了画布尺寸，则下次打开 board 或检测到 source version 变化时：

1. 更新 `documentSize`
2. 重建 preview
3. 因为此时通常拿不到原始 resize anchor，默认保持 item 中心点不变

这条规则的目标不是还原外部编辑时的全部上下文，而是尽量减少 board 布局突变。

---

## 16. 测试与验收建议

## 16.1 单元测试

- `.sutuboard` schema 序列化 / 反序列化
- path 与 source model 解析
- web object id 与 IndexedDB 读写
- snap 计算逻辑
- 启动恢复优先级

## 16.2 组件测试

- artboard 模式下左右编辑面板不显示
- 双击 item 进入编辑
- `Return to Artboard` 只在来源于 artboard 时可见
- 选中 item 才显示缩放 handle
- grid / snap 状态正确反映到 UI

## 16.3 集成测试

### Desktop

- 新建 artboard -> 新建 canvas -> 编辑 -> 返回 -> 重启恢复
- 外部 `.ora/.psd` 加入 board -> 重新打开 board 成功解析

### Web

- 新建 artboard -> 新建托管 canvas -> 编辑 -> 返回 -> 刷新恢复
- 拖图导入 -> 自动生成 canvas -> 导出 `.sutuboard`

## 16.4 E2E 验收标准

- Desktop 与 Web 都能进入 artboard 模式
- artboard 可平移、缩放、拖拽
- 吸附和网格可用
- 双击可进入编辑
- 返回后 preview 被更新
- Desktop 重启后恢复最近 artboard
- Web 刷新后恢复最近浏览器内 artboard

---

## 17. 实施建议顺序

为了降低风险，建议按以下顺序实现：

### Phase 1：壳层与最小闭环

- 上移 App shell
- 支持 mode 切换
- 支持新建空 artboard
- 支持 item 基本显示与移动

### Phase 2：进入编辑 / 返回

- 从 board 进入 canvas-edit
- 返回 board
- 恢复 board viewport
- 更新 preview

### Phase 3：存储打通

- Desktop `.sutuboard`
- Desktop 托管 canvas
- Web IndexedDB 持久化
- 启动恢复

### Phase 4：体验补齐

- snap / grid
- 拖图导入
- 删除语义
- 导出

---

## 18. 最终结论

artboard 模式本质上不是“给现有 canvas 再套一个视图”，而是：

> 在 Sutu 之上增加一个新的项目组织层。

这个层的正确做法是：

- 不破坏现有单画布编辑器
- 不把多个 canvas 的真实内容硬塞进一个文档
- 只保存编排信息、引用信息和 preview 缓存
- Desktop 与 Web 共享产品行为，但接受不同的底层存储实现

因此本方案的核心技术决策已经明确：

1. 顶层模式切分为 `canvas-edit` 与 `artboard-browse`
2. `.sutuboard` 使用 JSON，不使用 SQLite 作为主格式
3. Desktop 使用“主文件 + 托管目录”
4. Web 使用“浏览器内项目”
5. artboard 永远显示 preview，不加载所有 canvas 的完整编辑态
6. artboard 与 canvas-edit 通过“进入编辑 / 返回编排”的工作流连接

这套方案与当前 Sutu 的现有架构兼容，且具备明确的分阶段实施路径，适合作为后续真正实现的依据。
