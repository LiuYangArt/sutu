# AGY ↔ ArtBoard ↔ Sutu 双向联动独立方案（Codex 评审修订版）

> **定位原则**：本能力作为**独立联动模块**开发与演进，不侵入 Sutu 核心渲染/文档引擎。Sutu 仅通过 `@sutu/plugin-sdk` 提供通用的外链元数据、资产出入、只读叠层与侧栏插槽；`agy-artboard` 升级为本机并发安全的共享守护服务后，以独立插件 `plugins/artboard` 接入。

---

> [Phase 0](./phase-0.md) 先验证坐标、版本与身份规则。下文 daemon 与插件是另行交付的目标，独立于 Sutu 内部多画布迁移。

## 一、并发安全架构：`artboard-daemon`（修复单进程内的异步写覆盖漏洞）

> **代码核实结论**：本机 [board-store.mjs](file:///C:/Users/LiuYang/.gemini/config/plugins/artboard/src/board-store.mjs) 虽已使用原子文件写，但在单进程内仍存在两处并发覆盖隐患：
> 1. `pushLocalImages` 先读取 `board` 对象，再 `await` 异步图片预处理，最后写回旧对象，期间的 `resolveAnnotations` 等修改会被覆写；
> 2. `saveBoardState` 直接整块替换 `strokes`、`callouts`、`links`。
> 因此仅做成“单进程 daemon”并不足够，**必须在 daemon 内引入按 `boardId` 串行的乐观锁增量提交流水线**。

```mermaid
flowchart LR
    subgraph AGY["Antigravity (AGY)"]
        Agent["AI Agent"]
        McpAdapter["artboard MCP + MCP Apps 薄代理"]
        AgyPane["AGY ArtBoard 侧栏"]
    end

    subgraph Daemon["artboard-daemon (OS 独占锁 + 127.0.0.1 动态端口 + Token 鉴权)"]
        PreProc["无锁阶段: 异步图片预处理 / 缩略图 / 尺寸解析"]
        Queue["按 boardId 串行提交队列 (重读最新 version + 增量 Apply + 幂等去重)"]
        Store["BoardStore (唯一磁盘写入者)"]
        WS["鉴权 WebSocket 广播 (带单调递增 board.version)"]
    end

    subgraph Sutu["Sutu (plugins/artboard 独立插件)"]
        Worker["plugin worker (WS 断线重连 + 按 revision 补拉)"]
        Panel["右侧卡片流 / 一键弹开副屏无限画板"]
        Overlay["画布作用域只读叠层 (docId + imageId + sourceRevision)"]
    end

    Agent --> McpAdapter
    McpAdapter --> PreProc
    AgyPane <--> PreProc
    AgyPane <--> WS
    Worker <--> PreProc
    Worker <--> WS
    Worker <--> Panel
    Worker <--> Overlay
    PreProc --> Queue --> Store --> WS
```

### 1. 守护进程生命周期、抢锁与安全鉴权协议
- **OS 独占锁替代裸 `daemon.lock`**：按「当前登录用户 + 规范化 `ARTBOARD_DATA_DIR` 路径哈希」获取操作系统级独占文件锁；只有抢到独占锁的实例才能绑定 `127.0.0.1:0` 动态端口并原子发布实例描述文件 `instance.json`（含 `protocolVersion`、`instanceId`、`port`、当前用户私密可读的 `token`）。
- **防僵尸锁与端口误连**：客户端连接前校验 `protocolVersion`、`instanceId` 并完成 HTTP/WS Token 握手（校验 `Origin` 防止网页跨站连接）；若握手失败，仅当客户端自己成功重新拿到 OS 独占锁后才清理失效 `instance.json` 并拉起新 daemon。
- **优雅空闲退出**：所有客户端断开后延迟回收，退出前必须排空全部 `boardId` 串行提交队列，确保零在途写丢失。

### 2. 零覆盖写协议（同步升级 `app_save_board`，杜绝全量覆盖冲突）
- **锁外预处理，锁内增量提交**：图像解码、缩略图生成、文件拷贝全部在锁外完成；进入 `boardId` 串行队列后**重新读取当前最新版本**再应用增量操作。
- **强制乐观锁 + 幂等重试**（先按同板同请求 ID 查重，已提交且载荷一致则返回原确认，载荷不同则拒绝，再检查版本；不可重复创建卡片）：所有覆写/编辑类写请求**强制携带 `expectedBoardVersion`（不得设为可选）**与 `operationId`（保留近期操作 ID 表保证重试幂等）；版本不匹配直接返回 `VERSION_CONFLICT` + 最新快照，客户端保留本地 `dirty` 状态供合并重试。
- **同步改造现有 `app_save_board` 客户端**：现有 AGY 前端 `ui/app.mjs` 目前无版本号地全量发送 `strokes/callouts/links`，必须同步升级为携带 `baseVersion` + 增量操作（或由适配器保存客户端基础快照在提交时执行三方合并）；**无法提供基础版本的旧客户端禁止直接执行覆盖写**。

### 3. 完整向后兼容清单与数据适配层
向后兼容不仅限于 3 个工具，必须完整覆盖 [server.mjs](file:///C:/Users/LiuYang/.gemini/config/plugins/artboard/src/server.mjs) 现有全部读写入口，统一转接至 `artboard-daemon`：
- **Model/Agent MCP 工具**：`artboard_open`、`artboard_list_boards`、`artboard_get_feedback`、`artboard_resolve_annotations`；
- **MCP Apps 内部 UI 接口**：`app_save_board`、`app_upload_image`、`app_save_viewport` 及反馈包（Feedback Pack）烘焙接口；
- **字段适配层**：磁盘原有字段使用相对路径 `originalFile` 与 `origWidth` / `origHeight`，由 daemon API 适配层统一解析并输出客户端只读视图（绝对只读路径、`openCallouts` 等），不改动磁盘旧 JSON 兼容结构，并补齐旧数据加载、上传、批注、反馈包与断线重连契约测试。

---

## 二、解决双套批注坐标与画布裁切/扩边漂移

> **代码核实结论**：现有 ArtBoard 存在两套批注坐标——**绑定到单张图片的归一化坐标**（`0..1`）与**画板世界坐标**，且跨图批注可能同时覆盖多张图片。

为确保画布在 Sutu 内经历裁切、扩边、缩放后批注不错位，建立严格的坐标溯源协议：
1. **显式记录原图身份与累计变换**：双击打开卡片时，写入 `document.externalOrigin = { provider: 'artboard', containerId: boardId, itemId: imageId, sourceRevision, sourceSize: { width: origWidth, height: origHeight }, sourceToDocument: identity }`。
2. **列向量仿射复合与有效裁切范围持久化（随 Undo/Redo 同步记录）**：
   - 归一化图片批注先按 `sourceSize` 还原为原图像素坐标，再经 `sourceToDocument` 映射到当前画布；
   - 每次画布几何操作必须按**列向量矩阵左乘顺序复合**：$M_{\text{new}} = M_{\text{operation}} \times M_{\text{old}}$（严格复用画布实际锚点取整规则，绝不单独改写平移或缩放分量导致先扩边后缩放错位）；
   - **仅改 DPI 元数据**：像素坐标与 `sourceToDocument` 保持不变；
   - **有效裁切范围持久化**：同步记录原图在当前文档中的有效裁切区域并随 Undo/Redo 一起保存，防止「先裁掉批注区域、再扩边回来」时已裁掉的旧批注重新幽灵复活。
3. **跨多图批注处理**：仅对唯一绑定当前 `imageId` 的批注直接映射为画布内红框叠层；跨多图组合批注保留组身份，在 Sutu 侧栏以提示卡片展示，不强行错画成单图红框。

---

## 三、高效舒适的交互动线与 `v1 → v2` 版本谱系

### 1. 侧栏双态形态
- **停靠态（260~340px 窄侧栏）**：按 **Batch（批次）** 倒序展示清晰缩略图卡片（复用 `@sutu/ui-kit` 的 `PanelShell` + `ThumbnailCard`），最新 AGY 生图置顶、带未处理批注角标，顶部一键切换活跃板子。
- **弹开态（独立副屏/浮窗）**：需要大画板排布参考图或集中画批注时一键弹开完整无限画布（跨窗口仅同步可序列化状态）。

### 2. ArtBoard → Sutu：3 种直觉手势
- **直接拖入画布**：置入新图层并进入自由变换（当前有选区则自动贴合选区并套蒙版）；
- **双击卡片**：原分辨率新开画布，绑定 `externalOrigin` 回传脐带，并按 `(namespace, docId, documentEpoch, sourceRevision)` 作用域挂上只读批注叠层；
- **`Alt` + 拖拽**：生成画布角落可调透明度/水平翻转/可吸色的独立参考浮窗。

### 3. Sutu → ArtBoard：显式区分 3 种回传语义（防错绑版本）
回传接口强制携带 `boardId`、`operationId`、`pushKind`（不再仅靠活动板猜意图）：
- **`full_version`（整图新版本）**：仅当画布带 `externalOrigin` 且无局部选区时默认使用；由 daemon 原子在原图右侧创建新卡并建立 `parentImageId → newImageId` 谱系连边（附 `sourceRevision`）；
- **`region_patch`（局部选区补丁）**：仅当快照绑定有效 ArtBoard 原图且存在选区时，显式标记为局部补丁，除 `exportRect` 与原始 R8 Mask 外，**必须附带 `patchToSource`（补丁像素到原图坐标的仿射映射）**，计算方式为 `inverse(sourceToDocument) × imageToDocument`（列向量）。后者已包含导出偏移、留边和缩放，不能再加一次 `exportRect`。例如原图到文档是两倍缩放后平移 (−20, −40)，补丁到文档是半倍缩放后平移 (60, 80)，则补丁原点对应原图 (40, 60)，每像素对应 0.25 原图像素。缺蒙版、来源版本、映射或无法求逆时拒绝，保留结果供显式另存；
- **`independent`（独立参考/成果图）**：无外链画布或用户主动推入指定板子时，创建独立新卡片（导出前显式锁定 `boardId`）。无外链时即使当前有选区也走此分支，导出选区作为独立图片；不得构造空父图补丁。选区计算中禁止推送。所有分支导出都核对文档、代次、当前版本和选区版本，确认后再提示成功。

### 4. 批注叠层确认与断线补拉
- 严格区分**原图来源版本（`sourceRevision`）**与**守护服务当前板版本（`board.version`）**：在 Sutu 画布上点击批注红框标为解决时，携带绑定时的 `(boardId, imageId, calloutId)` 与当前缓存的 `expectedBoardVersion`、`operationId` 发往 daemon，**收到服务端确认后再隐藏叠层**（失败自动恢复并提示）；
- WebSocket 断线重连后按本地缓存的 `board.version` 自动增量拉取最新状态，刷新卡片流与画布叠层。

---

## 四、独立分阶段落地路线

- **Phase 1（`agy-artboard` 守护化与并发加固，2~3 天）**：实现 OS 独占锁、`artboard-daemon`（Token 鉴权 HTTP+WS）、按 `boardId` 串行提交队列与 `expectedBoardVersion`/`operationId` 增量写；现有全部 MCP 工具与 MCP Apps 接口改薄代理并跑通全套向后兼容契约测试。
- **Phase 2（Sutu 插件接入 MVP，1~2 天）**：通过 `@sutu/plugin-sdk` 挂接 `plugins/artboard`，打通「卡片流侧栏实时同步 + 拖拽入画布 + `Ctrl+Shift+B` 区分 `full_version / region_patch / independent` 回传」。
- **Phase 3（深度体验与坐标闭环，2~3 天）**：补齐 `sourceToDocument` 裁切/扩边联动、画布作用域只读批注叠层 + 服务端确认 Resolve、`Alt` 独立参考浮窗与一键弹开副屏无限画板。
