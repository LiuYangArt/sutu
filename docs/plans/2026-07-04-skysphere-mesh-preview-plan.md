# Skysphere Mesh Preview Plan

## 背景

当前 `sphere` 预览不是 mesh 渲染，而是 `skyspherePreview.ts` 中的 CPU 逐像素球面采样。它硬编码近似 90° 垂直 FOV，并把采样源限制到 1024px、预览目标限制到 960px。当前看到的“视角太广、转动时不够圆/有棱角感”，优先应从 FOV、预览分辨率与渲染路径处理，而不是继续强化 CPU preview。

目标：把 skysphere 预览升级为真实球面 mesh 预览，默认 55° FOV，并把 2:1 原图以全分辨率纹理映射到球体 UV 上，显示走 GPU 管线，对齐 UE/Blender sky sphere 的直观查看体验。

## 决策

1. 默认 FOV 使用 `55°`。
2. `sphere` 模式改为球 mesh 渲染，不再以 CPU ray sampling 作为主路径。
3. 3D sphere 显示必须使用原始 2:1 画布全分辨率纹理，不允许再压到 1024/960。
4. 预览显示必须走 GPU 管线，按常规 3D mesh + UV texture 渲染。
5. 如果需要资产格式，使用 GLB，不使用运行时 FBX。
6. 现有 `3d/SM_SkySphereA.FBX` 可作为源资产；需要 GLB 时用 Blender CLI 转换导出。
7. CPU preview 仅保留为 fallback 或调试路径，不作为默认体验。

## 技术方案

### 预览渲染

- 新增 skysphere GPU mesh preview renderer。
- 输入纹理来自当前画布/GPU canvas 的 2:1 equirectangular 内容。
- 纹理必须保持当前文档原始分辨率，例如 2048×1024 或 4096×2048，不再使用 `SOURCE_MAX_WIDTH = 1024` / `TARGET_MAX_WIDTH = 960` 这类 CPU 预览限制。
- 渲染目标按 viewport/devicePixelRatio 输出，纹理采样由 GPU 完成。
- 相机位于球心，渲染 inside-out sphere。
- 默认垂直 FOV：`55°`。
- 右键拖拽继续控制 yaw/pitch。
- pitch 继续限制在接近南北极前，避免翻转。

### Mesh 来源

优先级：

1. 程序生成高细分 UV sphere：最简单、无加载器、可控。
2. 使用 `SM_SkySphereA.glb`：当需要精确复用 Blender/UE mesh 形态时使用。
3. 禁止运行时直接加载 FBX。

建议第一版：先程序生成 `128 x 64` inside-out sphere。若视觉和 UE 不一致，再接入 GLB。

### GLB 转换

如需 GLB，使用 Blender CLI 从现有 FBX 导出：

```powershell
& "<blender.exe>" --background --factory-startup --python scripts/convert_skysphere_fbx_to_glb.py
```

脚本职责：

- 导入 `3d/SM_SkySphereA.FBX`。
- 清理非 mesh 对象。
- 确保 transform 被应用或保留为一致尺度。
- 导出 `3d/SM_SkySphereA.glb`。
- 输出 mesh 顶点数、三角面数、UV 状态，便于 agent 验证。

当前 FBX 已检查：约 `1986 vertices / 3968 triangles / radius 4096`，作为 sky sphere mesh 足够。

## 实施步骤

1. 加入 FOV 常量：`SKYSPHERE_PREVIEW_FOV_DEGREES = 55`。
2. 新增 GPU mesh preview renderer，先用程序生成球面 mesh。
3. 直接把当前 2:1 画布作为全分辨率纹理上传/绑定到 GPU，不做 1024/960 降采样。
4. 在 `CanvasSurface` 中把 `sphere` 模式切到 GPU mesh renderer。
5. 保留 CPU `renderSkyspherePreview` 为 fallback，并明确标记它允许降采样但不是默认路径。
6. 如程序生成 mesh 视觉不符合预期，再添加 Blender CLI 转换脚本并导出 GLB。
7. 如果引入 GLB，构建期转换为轻量 mesh buffer，避免运行时 FBX/重型加载器。

## 验证

最小验证：

- skysphere 文档进入 `sphere` 模式后默认 55° 视角。
- 4096×2048 文档在 sphere 模式中以全分辨率纹理显示，不出现 1024/960 预览降采样。
- 右键拖拽旋转平滑，无明显棱角/闪烁。
- 2:1 贴图水平 seam 连续。
- 切回 `plane` 模式不影响绘画链路。
- 不支持 WebGPU/WebGL 时能回退到 CPU preview 或明确报错。

建议截图 artifacts：

- `artifacts/skysphere-preview/fov-55-front.png`
- `artifacts/skysphere-preview/fov-55-yaw-90.png`
- `artifacts/skysphere-preview/seam-check.png`

## 风险

- WebGPU renderer 与当前画布 GPU 资源同步可能需要额外纹理拷贝，但不能以降采样作为默认解决方案。
- GLB 路线会增加资产管线；第一版不应依赖它。
- FOV 改小后空间感更自然，但可见范围减少；后续可考虑“视角：窄/标准/广”。

## 结论

先做：`55° FOV + GPU 球 mesh preview + 全分辨率 2:1 纹理映射`。

暂缓：运行时 GLB 加载。

按需：用 Blender CLI 把 `3d/SM_SkySphereA.FBX` 转成 `3d/SM_SkySphereA.glb`，作为源资产或离线转换输入。
