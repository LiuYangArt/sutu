# HeavyPaint Lasso Tex 两次错误重做复盘

> 日期：2026-08-18  
> 影响：原有 Lasso 选区与纯色填充回归；Texture 卡顿、抬笔消失、视觉错误；Fan 纹理选择器被确认是同图换名。

## 1. 症状

1. 第一版把 Lasso Tex 做成抬笔后向 Selection mask 填贴图，没有 HeavyPaint `accumulate=true` 的实时累积、末段方向和绘画笔画语义。
2. 第二版虽改成实时 GPU mesh，却破坏公共 Selection 结束链路：选区完成后可能没有选区，纯色没有颜色，Texture 抬笔后消失。
3. Texture 热路径出现明显卡顿，最终视觉只是稀疏杂点，与 HeavyPaint 的径向 wash、低频形变和颜色变化差距很大。
4. Jitter 只实现了简化 RGB 噪声，缺少 `vibrantColorDelta`、整笔 `Color Stroke/cjS` 和独立 UI 参数。
5. Fan 的三个“纹理”实际全部使用同一张位图，只改缩放和淡出，却以不同名称和预览呈现。

## 2. 影响范围

- 修改了 `useSelectionHandler`、pointer completion、Selection auto-fill 和 GPU accumulator 等公共路径。
- 正常 `pointerup` 后的尾随 `lostpointercapture` 可能再次执行取消，撤销刚完成的 Selection/Solid/Texture。
- Texture 初始化或贴图加载失败会静默回落到普通选区，用户只看到“没有颜色”。
- 单元测试全绿仍无法代表真实可用，错误实现一度被方案文档标记为已完成。

## 3. 根因

### 3.1 没有先固定参照物的行为契约

第一次方案把 HeavyPaint Lasso Tex 误解为“套索完成后填充纹理”，忽略它是自由轮廓 mesh 在拖动过程中反复 alpha-over 到同一绘画缓冲区的 stroke。

### 3.2 新功能侵入稳定的公共终止链路

第二次实现把 Texture 的异步 finish/cancel 接进 Selection commit 和 pointer completion。没有“每个 pointer session 只消费一个终止事件”的状态机，导致 `pointerup -> releasePointerCapture -> lostpointercapture` 双重结束。

### 3.3 复用边界判断错误

- 应复用的 Fan 颜色数学没有复用：`vibrantColorDelta`、Jitter 映射、稳定随机和噪声资源生命周期。
- 不应共享的工具状态被混淆：Fan 与 Lasso 应共享纹理目录，但应各自保存当前纹理和工具参数。
- 当前 Fan texture list 本身把资产与 Fan 专属缩放混在一起，掩盖了三个选项共用同一图片的问题。

### 3.4 资产验收指标错误

程序化资产只匹配全局 alpha 均值、方差和非零比例，没有匹配径向分环密度、连通域、最近邻距离、椭圆度和最终 shader 输出。统计“接近”却空间结构完全不同。

### 3.5 验证体系只证明代码可运行，没有证明产品行为正确

- 没覆盖真实 `pointerup -> lostpointercapture` 序列。
- 没同时断言 Selection store、蚂蚁线、活动层像素和历史条目。
- 没保存 HeavyPaint/Sutu 帧序列、差分图、像素 hash 和性能指标。
- 没先做 Phase 0 基线，就在已经回归的公共路径上继续迭代。

## 4. 为什么两次重做都没有及时停线

1. 方案把“架构意图”当成了“已验证事实”。
2. 看到局部单测和项目检查通过后提前宣布完成，没有使用用户真实操作序列验收。
3. 遇到视觉和生命周期问题时继续补条件分支，没有完整撤销错误接入重新建立基线。
4. 没审计 Fan 现有纹理目录的实际 URL/hash，就基于名称推断它们是不同资产。

## 5. 纠正措施

### 5.1 立即措施

1. 完整撤销两次未提交的错误实现，恢复当前 `HEAD` 的 Selection、Solid 和 pointer completion。
2. 在任何 Texture 代码重新接入前，用内置浏览器验证 Selection/Solid 基线和尾随 lost capture。
3. 以 `docs/plans/2026-08-18-heavypaint-lasso-tex-rebuild-plan.md` 为唯一方案；旧两份方案标记为已否决。

### 5.2 架构护栏

- Texture 使用独立的 `idle -> starting -> active -> committing/cancelling` 状态机。
- 不再把 Texture cancel 接入公共 Selection cancel。
- Selection/Solid 继续走原路径；Texture 只消费被动路径通知。
- Fan/Lasso 共用一个真实工具纹理目录和 picker，各自保存选择与渲染参数。
- Jitter 与 Color Stroke 分开开放，起笔时锁存。

### 5.3 验证护栏

- 三模式强制覆盖 `pointerup`、`pointerup -> lostpointercapture`、`pointercancel`。
- 断言最终状态和像素，不只断言函数调用。
- Texture 必须验证实时显示、方向变化、1/5/10 帧累积、抬笔 hash、undo/redo hash。
- 4K 长路径记录调度、剖分、绘制、合成 p50/p95 和 pending frame 峰值。
- 共享纹理目录对每项检查不同的资源 hash、预览 hash 和固定 UV 样本，禁止同图换名。

## 6. 长期排查入口

- HeavyPaint 研究：`docs/research/2026-08-12-heavypaint-lasso-tex-tool-analysis.md`
- 重建方案：`docs/plans/2026-08-18-heavypaint-lasso-tex-rebuild-plan.md`
- Selection 手势：`src/components/Canvas/useSelectionHandler.ts`
- Pointer 结束链路：`src/components/Canvas/inputSession/pointerUpOrchestrator.ts`
- Selection/Solid 接入：`src/components/Canvas/canvasRuntime/useCanvasSelectionToolRuntime.ts`
- Fan 纹理目录：`src/stores/fanBrushTextures.ts`
- Fan 颜色变化：`src/gpu/fanBrush/FanBrushPipeline.ts`、`fanBrushSampling.ts`

## 7. 完成判定

本问题只有在错误实现撤销、Selection/Solid 基线恢复、新 Texture 按 HeavyPaint 语义实现，并同时提交真实浏览器、像素、视觉和性能证据后才能关闭。项目检查或单元测试单独通过不构成完成。

## 8. 重建过程新增发现

重建后的首次真实浏览器验收发现：贴图上传目标只声明 `COPY_DST`，Chromium/Dawn 的 `copyExternalImageToTexture` 同时要求 `RENDER_ATTACHMENT`，导致单测通过但真机 GPU 校验失败、画面为空。修复后补充了资源 usage 断言，并把浏览器“零 GPU 错误 + 有实际像素”列为必过门禁。
