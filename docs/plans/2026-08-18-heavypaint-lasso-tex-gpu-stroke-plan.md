# HeavyPaint Lasso Tex GPU Stroke 重做方案

> **已否决：不得用于实现。** 该方案没有保护原 Selection/Solid 结束链路，也缺少真实 `pointerup -> lostpointercapture`、完整 Jitter 和资产空间结构门禁。后续唯一实施依据为 [HeavyPaint Lasso Tex 第二次重建方案](./2026-08-18-heavypaint-lasso-tex-rebuild-plan.md)。

> 日期：2026-08-18  
> 状态：已否决；不得作为实现依据  
> 替代方案：`2026-08-18-heavypaint-lasso-tex-implementation-plan.md` 中基于 selection mask / tile fill 的路线已被实测否决，不得继续复用。

## 1. 目标

实现与 HeavyPaint `Lasso Tex + accumulate=true` 相同的绘画模型：

```text
pointer path
  -> 当前完整自由轮廓
  -> NONZERO tessellation
  -> stroke-aligned UV vertices
  -> one GPU mesh draw into the persistent stroke accumulator
  -> existing GPU preview composites accumulator over active layer
  -> alpha-over accumulation on every accepted live frame
```

核心验收不是“套索完成后填充”，而是：

1. 按住拖动时，当前闭合轮廓内部实时出现纹理。
2. 每个被接受的 live frame 都把当前完整网格再次 alpha-over 到图层，颗粒随手势持续累积。
3. 纹理原点始终是当前末点，方向由当前最后 5 个有效线段决定；改变末段方向会改变后续累积的纹理方向。
4. 抬笔只把 accumulator 一次提交到活动图层并固化一次历史，画面不跳变、不消失。
5. 性能不随 pointermove backlog 无界恶化，4K 画布也不生成整画布 CPU mask。

## 2. 已否决路线

以下做法禁止重新引入：

- 每次 pointermove 调 `pathToMask` 或创建整画布 `ImageData`。
- 实时阶段扫描 selection mask alpha bounds。
- 每帧上传整张 selection mask。
- 把所有 pointermove 串入 Promise 队列逐个补画。
- 每帧、每 tile 捕获 history after snapshot。
- 每帧 GPU→CPU readback。
- 用 selection auto-fill、`commitSelectionFill` 或 tile fullscreen quad 模拟 Lasso Tex stroke。
- 把 commit-only 或 preview-only 版本标记为阶段性交付。

旧实现已经从工作区删除，不保留兼容层、migration 或 fallback。

## 3. HeavyPaint 参考语义

### 3.1 输入与几何

- Lasso 每个采样点直接追加到 stroke 点数组。
- 当前完整轮廓用 `libtess`、`GLU_TESS_WINDING_NONZERO` 剖分，允许凹形和自交。
- HeavyPaint 在 NONZERO 剖分后固定执行 Delaunay edge refinement；一致性实现同样执行，避免自交和细长三角形边缘出现覆盖差异。
- 一帧是一个 triangle-list mesh，一次 draw，不生成 selection bitmap。

### 3.2 UV

- 原点：当前路径末点。
- 方向：最后最多 5 个点组成的窗口内，对每个有效线段求单位方向，再平均并归一化。
- 法线：方向的垂直向量。
- 基础尺度：`size * 10 * 2^subd`；Lasso 不做路径 subdivision，但 UV density 仍保留 preset 的 `subd` 语义。
- 顶点 UV：位置相对末点投影到方向/法线坐标系。
- shader 再应用 `txX=-2.21`、`txY=-3`、`dA=0.54` 对应的 distortion scale。

### 3.3 accumulate

- 每次 live draw 使用当前完整网格，直接 alpha-over 到同一笔持续存在的 GPU stroke accumulator；现有 GPU layer preview 将它实时显示在活动图层之上。
- 上一次 live draw 的结果保留；不恢复起笔快照。
- `wetness=0`，无需每帧读取起笔纹理做湿混。
- 当前坐标数组长度参与精确 random seed：`seed1=(time||firstX)+length*12.9898`、`seed2=(time+4000||firstY)+length*78.233`，使连续帧的颗粒和色云有变化。
- 起笔快照只服务 cancel 和一次 undo。

## 4. Sutu 数据流

```text
Unified pointer route
  -> existing Lasso gesture state machine
  -> LassoTextureStrokeSession (ref-owned point buffer)
  -> RAF latest-only frame scheduler
  -> tessellate current contour on CPU
  -> upload compact vertex buffer
  -> draw current mesh into persistent GPU stroke accumulator
  -> existing dirty-region GPU preview composite
pointerup
  -> drain latest pending frame
  -> finalize one GPU stroke history entry
  -> schedule dirty tiles CPU sync outside live path
```

现有 Lasso 手势仍负责 freehand、Alt polygonal、Spline 触发、取消和工具切换。新增 stroke session 只接收同一入口已经接受的点，不建立第二套 pointer/keydown 分发。

### 4.1 热路径状态

实时点数组由现有 Lasso 状态机持有；stroke session 在每次接收已接受路径时复制到 ref，以隔离异步帧和选区状态变更：

- `begin(point, lockedSettings)`
- `append(point)`
- `end(finalPoint)`
- `cancel(reason)`

GPU stroke 不自行创建第二套输入分发；它只消费现有 Lasso 状态机已经接受的完整路径快照。

### 4.2 帧调度

- pointer event 只追加点并标记 dirty。
- 一次 RAF 最多执行一次 tessellate + draw。
- GPU 忙或上一帧尚未编码时，仅保留最新完整路径状态；中间过期显示帧丢弃，不建立 Promise backlog。
- pointerup 先追加最后点，再同步请求 drain 最新状态；finalize 只等待这一帧，不追赶所有过期事件。
- 记录采样数、实际绘制帧数、丢弃帧数、tessellation/draw/composite 耗时，供性能验收读取。

这里的“丢帧”仅丢弃显示更新；被合并期间收到的路径点仍全部保留在下一次完整轮廓中。

## 5. 模块设计

### 5.1 `src/gpu/lassoStroke/lassoTessellation.ts`

职责：

- 接收紧凑路径点。
- 去除连续重复点和不可用数值。
- 使用成熟 `libtess` 实现 NONZERO tessellation。
- 输出 positions 与一次计算完成的 UV。
- 同时输出 mesh bounds/dirty rect。

不得依赖 DOM Canvas、ImageData、selection store 或 React。

计划采用已有生态的 `libtess` 包；实施前先检查包类型与浏览器构建兼容性。若包缺少 TypeScript 类型，只增加最小本地声明，不复制整份库源码。

### 5.2 `src/gpu/lassoStroke/LassoTextureStrokePipeline.ts`

职责：

- 持久 vertex buffer，按容量增长后复用。
- 持久 uniform buffer，禁止每 tile/每帧新建。
- 持久 texture、sampler 和 bind group。
- triangle-list 一次 draw 写当前 GPU stroke accumulator target，不在每帧触碰图层历史。
- shader 实现 HeavyPaint Lasso Tex 的纹理、形变和颜色语义。

绘制目标是活动图层 GPU texture，不是 selection preview texture，也不是 selection-fill 临时 tile。

### 5.3 `src/gpu/lassoStroke/renderLassoTextureToAccumulator.ts`

职责：

- 管理 stroke begin/draw/end/cancel。
- 复用 `GPUStrokeAccumulator` 的 begin、dirty rect、preview 与 clear 生命周期。
- 每帧只向同一 accumulator 做一次 premultiplied alpha-over draw。
- 抬笔复用现有 `GpuStrokeCommitCoordinator`，一次捕获 before/after 并 finalize。
- cancel 直接清空 accumulator；活动图层从未被实时帧修改，无需回滚。
- 提供 dirty rect 给合成器。

### 5.4 `src/components/Canvas/lassoTexture/useLassoTextureStrokeSession.ts`

职责：

- 锁存颜色、opacity、size、seed、layer id。
- 维护 ref-owned point buffer。
- 使用 RAF latest-only scheduler。
- 处理 end/cancel/unmount/device-lost。
- 调用现有 brush GPU preview、history 与提交接口。

这个 hook 不生成 selection mask，不做 readback，不更新 thumbnail。

## 6. 图层、合成和持久化

### 6.1 实时显示

- live 像素真相是现有 persistent GPU stroke accumulator，活动图层 GPU tile 保持不变直至抬笔。
- 每帧只合成 mesh dirty rect；同一 RAF 内 union dirty rect。
- 不调用无 clip 的 `compositeAndRender()` 完整重绘。
- live session 激活时 GPU canvas 保持显示；CPU canvas 不允许覆盖有 pending GPU dirty tiles 的活动层。

### 6.2 抬笔

顺序固定：

1. drain 最新 mesh frame。
2. 通过现有 stroke coordinator 把 accumulator 一次提交到活动图层。
3. 捕获 lifetime dirty tiles 的 history before/after 并 finalize 一条 stroke history。
4. 标记 GPU dirty tiles，并异步安排 GPU→CPU tile sync。
5. CPU sync 成功后更新 thumbnail；sync 不阻塞画面持久显示。
6. 结束 live display ownership。

不得把 readback 成功作为“保留 GPU stroke”的条件。CPU sync 失败应保留 GPU 真相并报告可恢复错误，不能自动回滚已完成 stroke。

### 6.3 取消

- Escape、pointercancel、切工具、窗口失焦、设备丢失均清空 accumulator，不生成图层写入。
- 清理 pending RAF 和临时 session，不生成历史。
- 若设备已丢失而 GPU snapshot 无法恢复，使用起笔时已有的 CPU backup；CPU backup 只在起笔建立一次。

## 7. 纹理与 shader 对齐

锁定 HeavyPaint 参数：

- `radialGradientGrainy` 等效原创 alpha texture，NEAREST + clamp。
- `noise_color_blur` 等效原创 RGB noise，LINEAR + mirror-repeat。
- `dA=0.54`、`dX=0.022`、`dY=0.026`；`dX/dY` 只作用于低频彩色噪声坐标，不作用于颗粒纹理 UV。
- `txX=-2.21`、`txY=-3`。
- `rtO=0.2`。
- `clM=0.44`；创建 stroke 时统一乘 `clM*0.5`，因此 `dC=0.0638`、`cjS=0.22`，`txC` 取默认值再得到 `0.22`。
- `cjV=2`、`cjP=0`、`wetness=0`、`prSz=false`、`prOp=false`。

纹理获取遵循：逆向统计特征 → 程序化原创生成 → 必要时 Yunwu 仅作候选。HeavyPaint 原始资产只用于本地研究，不提交。

生成脚本和固定 seed 必须随资产提交；验证尺寸、alpha 直方图、径向密度、RGB 均值/方差、边缘连续性和固定 UV 样本。

## 8. UX

- 不新增左侧工具或快捷键。
- 集成现有 Lasso Toolbar，结果模式为“仅选区 / 纯色填充 / Lasso Tex”。
- 选择 Lasso Tex 时仍使用现有 Lasso 手势，但它的绘画输出走 GPU stroke；抬笔后恢复起笔前选区，不额外创建一条选区历史。
- 第一版只暴露 opacity 与 texture size，其他参数锁定为 HeavyPaint preset。
- 用户可见文案同步 `en-US` 与 `zh-CN`。

开放问题已固定：Lasso Tex 是绘画 stroke，不是 selection-fill operation；现有选区只用于 UX/后续操作，不参与实时材质栅格化。

## 9. 实施顺序

### Phase 1：独立 mesh parity harness

1. 接入 libtess。
2. 完成 NONZERO tessellation、Delaunay edge refinement、末端方向、UV、bounds 纯函数。
3. 用凸形、凹形、自交、重复点、短路径 fixture 验证面积和稳定性。
4. 在离屏 GPU target 绘制固定路径，验证 shader 和纹理统计。

Phase 1 未通过不得接入 Canvas 输入。

### Phase 2：GPU layer live stroke

1. 接入活动 layer GPU target。
2. 实现持久资源与一次 draw。
3. 实现 RAF latest-only、dirty rect composite。
4. 实现一次 history before/after、cancel rollback。
5. 验证抬笔后 GPU 结果持续存在，再接 CPU sync。

### Phase 3：Lasso UX 接线

1. 从现有 selection handler 直接把增量点传给 session。
2. 接 Toolbar/settings/i18n。
3. 覆盖 freehand、Alt polygonal、Spline 转换、布尔选区共存。
4. 任何模式切换均不建立输入旁路。

### Phase 4：视觉和性能校准

固定 2048 和 4096 画布、相同路径、size=200、opacity=1：

- 拖动中连续截图/视频。
- 末段 0°、45°、90° 转向对照。
- 1、5、10 个 live draw 后的 alpha/颜色统计。
- HeavyPaint 与 Sutu 原图、差分图、直方图。
- 4K 长路径的 p50/p95 tessellation、draw、present 时间和 dropped frame ratio。

artifacts 保存到 `artifacts/lasso-tex-gpu-stroke/`。

## 10. 验证门禁

### 正确性

- NONZERO 自交覆盖与参考一致。
- UV 原点、最后 5 点方向、负缩放和 point-count random offset 有单测。
- live 连续帧 alpha 递增。
- 抬笔前后像素 hash 一致，不消失、不重画一次。
- cancel 恢复起笔 hash。
- 一次 stroke 只有一条 undo；redo 恢复最终 hash。

### 性能

- pointermove 热路径没有 `ImageData`、Canvas2D、selection mask upload、readback。
- scheduler pending frame 上限为 1，不存在随输入增长的 Promise queue。
- 每帧一个 mesh upload、一个 layer draw；无 per-tile uniform buffer/bind group 创建。
- live 不捕获 history after。
- 4K 连续拖动不能出现输入结束后继续追赶旧帧。

### 项目验证

- 使用 `code-change-verification` 的 standard profile。
- 内置浏览器完成动态行为和性能验证。
- 保存可读日志、截图、帧指标和 artifacts。
- 完成后清理开发和浏览器进程。

## 11. 失败处理

- tessellation 失败：跳过该 live frame，保留上一帧结果并记录错误；不退化为 selection mask fill。
- 纹理加载失败：阻止开始 stroke，明确提示；不静默变纯色。
- GPU draw 失败：取消当前 stroke并恢复 before；不保留半条历史。
- CPU sync 失败：GPU stroke 保留，标记 pending sync 并提示；不得因同步失败让画面消失。
- 性能门禁不达标：停止 UX 扩展，先优化 mesh/scheduler/present；不得用降低最终像素质量掩盖架构问题。
