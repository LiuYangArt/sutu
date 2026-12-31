# Sutu Plugin SDK 与 `manifest.json` 契约草案（Codex 评审修订版）

> **草案验证**　运行 `pnpm verify:v2` 会把下列三个 TypeScript 代码块作为同一模块检查。侧栏组件由宿主示例声明占位，[仿射与回贴判定](./snapshot-example.ts) 用于契约测试。尚未交付宿主、插件或后台服务。
> - **唯一真相源**：迁移后所有接口与运行时 JSON Schema 均由 `packages/contracts` 统一生成，避免多份文档与实现漂移；取消硬性行数限制，以“契约完整 + 另附 50 行最小入门模板”为准。
> - **信任边界明示**：首版仅运行**官方内置与用户主动信任的插件**；`permissions` 用于声明式能力管控、MCP 授权二次确认与防误用校验，不宣称构成浏览器级恶意代码隔离沙箱。

---

## 一、`manifest.json` 规范（懒加载 + 权限与 MCP 显式声明）

静态声明 `contributes`，宿主启动时零执行插件代码即可渲染菜单、侧栏入口与快捷键表，触发时按需懒加载。`exposeToMcp` 仅表示插件“申请暴露”，最终是否开放由宿主安全策略与用户开关共同授权。

```json
{
  "$schema": "./sutu-plugin-manifest.schema.json",
  "id": "sutu.artboard",
  "name": "ArtBoard 联动",
  "version": "0.1.0",
  "sdkVersion": "^1.0.0",
  "trustLevel": "trusted-local",
  "entry": {
    "renderer": "./dist/renderer.mjs",
    "worker": "./dist/worker.mjs"
  },
  "permissions": [
    "canvas:read",
    "canvas:write",
    "canvas:export",
    "overlay",
    "network:localhost"
  ],
  "contributes": {
    "panels": [
      {
        "id": "artboard.sidebar",
        "title": "ArtBoard",
        "icon": "layout-grid",
        "defaultSlot": "right",
        "allowPopout": true
      }
    ],
    "commands": [
      {
        "id": "artboard.pushCurrent",
        "title": "推送当前画布/选区到 ArtBoard",
        "defaultShortcut": "Mod+Shift+B",
        "exposeToMcp": true
      }
    ]
  }
}
```

---

## 二、`@sutu/plugin-sdk` 强类型 TypeScript 契约

关键修订：
1. 用**不可变 `snapshotId` + 宿主签发短期 `assetId`** 取代裸 `filePath` 和单一 `rect`，彻底杜绝异步生图跨画布误贴与尺寸缩放错位；
2. 用**可判别联合 `EngineAction`** 取代 `Record<string, unknown>`；
3. 每次激活注入 **`generation` + `AbortSignal`**，热重载/卸载先吊销旧代写权限并中止在途异步任务；
4. 受信任面板直接返回 **React Component**（宿主通过固定 Import Map 单例挂载进主 React 树共享 Theme Context；弹出独立 `BrowserWindow` 时仅同步可序列化状态并在新窗独立建根）。

```ts
import type { ComponentType } from 'react';

export type Disposable = () => void;

/** 半开整数像素边界 [x, x + w) × [y, y + h) */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Affine2D {
  a: number; b: number; c: number; d: number; tx: number; ty: number;
}

/** 通用外部来源元数据（支持版本谱系与坐标变换溯源） */
export interface ExternalOrigin {
  provider: string; // e.g. 'artboard' | 'ai-generator' | 'eagle'
  containerId?: string; // e.g. boardId
  itemId: string; // e.g. imageId / generationId
  sourceRevision?: number;
  sourceSize?: { width: number; height: number };
  /** 原图坐标到当前文档像素坐标的累计变换（裁切/扩边/重采样时同步更新） */
  sourceToDocument?: Affine2D;
  meta?: Record<string, unknown>;
}

/** 统一文档目标定位（所有读取与写入入口显式绑定，杜绝跨画布误操作） */
export interface DocumentTarget {
  workspaceId: string;
  docId: string;
  documentEpoch: number;
}

export type WriteTarget = DocumentTarget & { expectedRevision: number };
export type ExportTarget = WriteTarget & { expectedSelectionRevision: number };

/** 文档色彩空间、工作精度与 ICC 配置元数据 */
export interface ColorProfile {
  workingSpace: 'srgb' | 'display-p3' | 'linear-srgb';
  pixelFormat: 'rgba8unorm' | 'rgba16float';
  iccName?: string;
  hasEmbeddedIcc: boolean;
}

/** 视口级非破坏性 3D LUT 预览配置（仅作用于显示，不影响像素/导出/吸管；不接受任意裸路径） */
export interface DisplayLutConfig {
  id: string;
  size?: 17 | 33 | 65;
  /** 支持内置预设 ID（如 'value-check-grayscale'）或宿主签发的受控 .cube/.icc 资产 ID（由 UtilityProcess lcms2 烘焙） */
  presetId?: string;
  assetId?: string;
  intensity?: number; // 0..1，默认 1
  renderingIntent?: 'perceptual' | 'relative-colorimetric' | 'saturation' | 'absolute-colorimetric';
}

/** 强类型色彩校正规格（避免 Record<string, unknown>，提交直接走 dispatchTransaction 原子事务） */
export type ColorAdjustmentSpec =
  | { kind: 'curves'; channel: 'rgb' | 'r' | 'g' | 'b'; points: Array<{ x: number; y: number }> }
  | { kind: 'levels'; inBlack: number; inGamma: number; inWhite: number; outBlack: number; outWhite: number }
  | { kind: 'hsl'; hueDeg: number; saturation: number; lightness: number }
  | { kind: 'color-balance'; shadows: [number, number, number]; midtones: [number, number, number]; highlights: [number, number, number] }
  | { kind: 'lut-3d'; assetId: string; intensity: number };

/** 宿主签发的短期受控图像/色彩资产引用（校验目录、类型、大小、有效期与任务租约） */
export interface ManagedAssetRef {
  assetId: string;
  mimeType: 'image/png' | 'image/webp' | 'image/raw-r8' | 'application/x-cube-lut' | 'application/vnd.iccprofile';
  width: number;
  height: number;
  expiresAt: number;
  pinned?: boolean; // 用于 STALE_SNAPSHOT 后保留生成图供用户手动恢复
}

/** 版本化文档体检快照（低 Token，且完整保留写入权限判断所需语义） */
export interface DocumentInspection {
  schemaVersion: 1;
  workspaceId: string;
  docId: string;
  docKind: 'canvas' | 'skysphere';
  documentEpoch: number;
  revision: number;
  selectionRevision: number;
  width: number;
  height: number;
  dpi: number;
  colorProfile: ColorProfile;
  writeState: 'idle' | 'stroke' | 'transform' | 'committing' | 'closing';
  activeLayerId: string | null;
  selectionState: 'none' | 'pending' | 'ready';
  selectionBounds: Rect | null;
  externalOrigin?: ExternalOrigin;
  layers: Array<{
    id: string;
    parentId: string | null;
    kind: 'raster' | 'adjustment' | 'group' | 'background';
    name: string;
    visible: boolean;
    locked: boolean;
    /** 明确统一为 0..1 浮点 */
    opacity: number;
    blendMode: string;
    /** 增量维护的非空像素包围盒，查询绝不扫全图 */
    contentBounds: Rect | null;
  }>;
}

export interface ExportAssetRequest {
  target: ExportTarget;
  scope: 'composite' | 'layer' | 'selection';
  layerId?: string;
  padding?: number;
  includeMask?: boolean;
}

/** 不可变导出快照：绑定目标画布身份、精确坐标变换与原始 R8 蒙版 */
export interface ExportAssetResult {
  snapshotId: string;
  workspaceId: string;
  docId: string;
  documentEpoch: number;
  baseRevision: number;
  selectionRevision: number;
  targetLayerId: string | null;
  selectionBounds: Rect | null;
  exportRect: Rect;
  imageSize: { width: number; height: number };
  imageToDocument: Affine2D;
  colorSpace: 'srgb' | 'display-p3';
  alphaMode: 'premultiplied' | 'straight';
  image: ManagedAssetRef;
  mask?: ManagedAssetRef;
  origin?: ExternalOrigin;
}

export type PlaceImageErrorCode = 'BUSY' | 'STALE_SNAPSHOT' | 'SIZE_MISMATCH' | 'UNSUPPORTED_DOC_KIND';

/** 仅允许在单文档原子事务中立即提交的像素置入请求 */
export type CommittedImagePlacement = {
  mode: 'commit_to_snapshot';
  snapshotId: string;
  assetId: string;
  sizeMismatchPolicy: 'fit' | 'cover' | 'reject';
  featherPolicy: 'reuse_mask' | 'add_feather';
  extraFeatherPx?: number;
  layerName?: string;
  origin?: ExternalOrigin;
};

/** 跨文档 / 独立窗口 / 交互会话类快捷置入（不进入单文档原子事务） */
export type QuickPlaceImageRequest =
  | CommittedImagePlacement
  | { mode: 'new_document' | 'reference_float'; assetId: string; layerName?: string; origin?: ExternalOrigin }
  | {
      mode: 'transform_layer' | 'selection_masked';
      target: WriteTarget;
      assetId: string;
      rect?: Rect;
      layerName?: string;
      origin?: ExternalOrigin;
    };

/** 确定性程序化笔触参数（完整携带笔刷快照、资源哈希与随机种子，覆盖 Dual Brush / Wet Edge） */
export interface DeterministicStrokeSpec {
  brushSnapshotId: string;
  resourceHash: string;
  seed: number;
  colorHex: string;
  points: Array<{ x: number; y: number; pressure: number; tiltX?: number; tiltY?: number; rotation?: number; dtMs: number }>;
}

/** 强类型可判别联合同文档动作（绝不包含新建文档/弹窗/交互会话等外部副作用） */
export type EngineAction =
  | { type: 'layer.create'; name: string; parentId?: string | null; aboveLayerId?: string | null }
  | { type: 'layer.update'; layerId: string; patch: { name?: string; visible?: boolean; opacity?: number; blendMode?: string } }
  | { type: 'layer.delete'; layerId: string }
  | { type: 'selection.setRect'; rect: Rect; featherPx?: number }
  | { type: 'selection.clear' }
  | { type: 'stroke.draw'; layerId: string; strokes: DeterministicStrokeSpec[] }
  | { type: 'color.applyAdjustment'; layerId: string; scope: 'layer' | 'selection'; spec: ColorAdjustmentSpec }
  | { type: 'image.commitToSnapshot'; placement: CommittedImagePlacement };

/** 仅适用于简单参数表单的强类型 SchemaPanel 契约 */
export type SchemaField<K extends string = string> =
  | { key: K; label: string; kind: 'text' | 'textarea'; defaultValue?: string; required?: boolean; placeholder?: string }
  | { key: K; label: string; kind: 'slider'; min: number; max: number; step?: number; defaultValue: number; unit?: string }
  | { key: K; label: string; kind: 'toggle'; defaultValue: boolean }
  | { key: K; label: string; kind: 'select'; defaultValue: string; options: Array<{ label: string; value: string }> };

export interface SchemaPanelSpec<TValues extends Record<string, unknown>> {
  fields: Array<SchemaField<Extract<keyof TValues, string>>>;
  submitLabel: string;
  cancellable?: boolean;
  validate?: (values: TValues) => string | null;
  onSubmit: (values: TValues, signal: AbortSignal) => Promise<void>;
}

export interface PluginPanelProps {
  api: RendererPluginAPI;
  poppedOut: boolean;
}

/** 画布只读非打印矢量叠层（严格按 namespace + docId + sourceRevision 隔离） */
export type ReferenceOverlayItem =
  | { id: string; kind: 'box'; rect: Rect; label?: string; color?: string; badge?: string; clickable?: boolean }
  | { id: string; kind: 'path'; points: Array<{ x: number; y: number }>; color?: string; width?: number }
  | { id: string; kind: 'label'; x: number; y: number; text: string; color?: string };

export interface OverlayScope {
  namespace: string;
  docId: string;
  documentEpoch: number;
  sourceRevision?: number;
}

export interface RendererPluginAPI {
  readonly pluginId: string;
  /** 每次激活递增，热重载卸载时自动吊销旧代写入权限并触发 signal.abort() */
  readonly generation: number;
  readonly signal: AbortSignal;

  worker: {
    invoke<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
    onEvent<T = unknown>(topic: string, handler: (payload: T) => void): Disposable;
  };

  commands: {
    register(id: string, handler: (args?: Record<string, unknown>) => Promise<unknown> | unknown): Disposable;
  };

  ui: {
    /** 受信任插件返回 React Component，由宿主在共享单例树内挂载；弹出副屏时仅同步可序列化状态 */
    registerPanel(panelId: string, Component: ComponentType<PluginPanelProps>): Disposable;
    registerSchemaPanel<TValues extends Record<string, unknown>>(panelId: string, spec: SchemaPanelSpec<TValues>): Disposable;
    notify(message: string, tone?: 'info' | 'success' | 'warning' | 'error'): void;
  };

  canvas: {
    activeTarget(): Promise<DocumentTarget>;
    inspect(target: DocumentTarget): Promise<DocumentInspection>;
    exportAsset(req: ExportAssetRequest): Promise<ExportAssetResult>;
    /** 快捷置入（支持跨文档、浮窗、交互变换或快照回贴） */
    placeExternalImage(req: QuickPlaceImageRequest): Promise<{ ok: true; layerId?: string; docId?: string } | { ok: false; code: PlaceImageErrorCode; message: string }>;
    /** 同文档两阶段原子事务（强制绑定 DocumentTarget + expectedRevision） */
    dispatchTransaction(
      target: WriteTarget,
      label: string,
      actions: ReadonlyArray<EngineAction>,
    ): Promise<{ ok: true; revision: number } | { ok: false; code: 'BUSY' | 'STALE_TARGET' | 'ABORTED' | 'DEVICE_LOST'; message: string }>;
    /** 在 STALE_SNAPSHOT 后固定资产租约，供历史列表保留以便用户手动重定位 */
    pinAsset(assetId: string): Promise<void>;
    /** 视口级非破坏性 3D LUT（按 namespace + docId 隔离，热重载自动清理；仅用于显示，不影响导出与吸管） */
    setDisplayLut(scope: { namespace: string; docId: string }, config: DisplayLutConfig | null): Promise<void>;
    /** 调色滑块实时预览（交互会话态，遇 Stroke/Closing 拒绝；提交统一走 dispatchTransaction + color.applyAdjustment） */
    previewColorAdjustment(target: WriteTarget, spec: ColorAdjustmentSpec | null): Promise<{ ok: true } | { ok: false; code: 'BUSY' | 'STALE_TARGET' }>;
  };

  overlay: {
    setItems(scope: OverlayScope, items: ReferenceOverlayItem[]): void;
    clear(namespace: string, docId?: string): void;
    onItemClick(namespace: string, handler: (e: { target: DocumentTarget; itemId: string; sourceRevision?: number }) => void): Disposable;
  };

  events: {
    on(event: 'document:opened' | 'document:saved' | 'selection:changed' | 'stroke:committed', handler: (payload: unknown) => void): Disposable;
  };

  storage: {
    get<T>(key: string, fallback: T): Promise<T>;
    set<T>(key: string, value: T): Promise<void>;
  };
}

export interface WorkerPluginAPI {
  readonly pluginId: string;
  readonly scratchDir: string;
  readonly signal: AbortSignal;
  /** Worker 统一按 assetId 读写资产（宿主按插件权限鉴权并管理租约，彻底消除裸路径权限不一致） */
  assets: {
    openRead(assetId: string): Promise<{ bytes: Uint8Array; mimeType: string; width: number; height: number }>;
    registerOutput(filePathInScratch: string, meta: { mimeType: 'image/png' | 'image/webp'; width: number; height: number }): Promise<ManagedAssetRef>;
  };
  handle<TParams = unknown, TRes = unknown>(method: string, fn: (params: TParams, signal: AbortSignal) => Promise<TRes>): Disposable;
  emit(topic: string, payload?: unknown): void;
}

export type ActivateRenderer = (api: RendererPluginAPI) => void | Disposable | Promise<void | Disposable>;
export type ActivateWorker = (api: WorkerPluginAPI) => void | Disposable | Promise<void | Disposable>;
```

---

**宿主校验**　仅交互命令起点可以调用 `activeTarget()`。外部请求显式传入目标。导出在同一仲裁点重验文档和选区版本，冲突时拒绝。快照提交从不可变记录恢复写目标，重验活动文档、代次、文档与选区版本、插件代次及写状态。批处理内还要匹配外层目标。快照过期返回 `STALE_SNAPSHOT`，忙碌返回 `BUSY`，都不改历史。调用方和宿主均需处理取消，后台重试复用原始请求的 `operationId`。

## 三、接入示例 ①：`plugins/artboard`（全 `assetId` 传递、明确目标板与分离版本号）

```ts
// plugins/artboard/src/renderer.tsx（零自定义 CSS，只组合宿主 @sutu/ui-kit 的 PanelShell / ThumbnailCard）
import { patchToSource } from './snapshot-example';
declare const ArtBoardSidebarView: ComponentType<PluginPanelProps>;

type BoardPush = { boardId: string; operationId: string; imageAssetId: string } & (
  | { pushKind: 'independent' }
  | ({ parentImageId: string; sourceRevision: number } & (
    | { pushKind: 'full_version' }
    | { pushKind: 'region_patch'; exportRect: Rect; maskAssetId: string; patchToSource: Affine2D }
  ))
);

function exportTarget(info: DocumentInspection): ExportTarget {
  return { workspaceId: info.workspaceId, docId: info.docId, documentEpoch: info.documentEpoch,
    expectedRevision: info.revision, expectedSelectionRevision: info.selectionRevision };
}

export const activate: ActivateRenderer = (api) => {
  const dCmd = api.commands.register('artboard.pushCurrent', async () => {
    const info = await api.canvas.inspect(await api.canvas.activeTarget());
    if (info.docKind === 'skysphere') {
      api.ui.notify('全景画布暂不支持矩形局部回传，请导出展开图', 'warning');
      return;
    }
    if (info.selectionState === 'pending') {
      api.ui.notify('选区仍在计算中，请稍后重试', 'warning');
      return;
    }

    // 导出前显式锁定目标板（禁止异步完成后再读当前活动板导致错推）
    const link = info.externalOrigin?.provider === 'artboard' ? info.externalOrigin : undefined;
    const boardId = link ? link.containerId
      : await api.worker.invoke<string>('getSelectedTargetBoardId', undefined, api.signal);
    if (!boardId) throw new Error('Missing target board');
    const hasReadySelection = info.selectionState === 'ready';

    const snap = await api.canvas.exportAsset({
      target: exportTarget(info),
      scope: hasReadySelection ? 'selection' : 'composite',
      includeMask: hasReadySelection,
    });
    const common = { boardId, operationId: crypto.randomUUID(), imageAssetId: snap.image.assetId };
    let payload: BoardPush;
    if (!link) {
      payload = { ...common, pushKind: 'independent' };
    } else {
      const origin = snap.origin;
      if (origin?.provider !== 'artboard' || origin.containerId !== boardId ||
          origin.itemId !== link.itemId || origin.sourceRevision === undefined ||
          origin.sourceRevision !== link.sourceRevision) throw new Error('Stale ArtBoard link');
      const parent = { ...common, parentImageId: origin.itemId, sourceRevision: origin.sourceRevision };
      if (hasReadySelection) {
        if (!origin.sourceToDocument || snap.mask?.mimeType !== 'image/raw-r8')
          throw new Error('Missing patch mapping or mask');
        payload = { ...parent, pushKind: 'region_patch', exportRect: snap.exportRect,
          maskAssetId: snap.mask.assetId,
          patchToSource: patchToSource(origin.sourceToDocument, snap.imageToDocument) };
      } else {
        payload = { ...parent, pushKind: 'full_version' };
      }
    }
    await api.worker.invoke('pushAsset', payload, api.signal);
    api.ui.notify('已推送到 ArtBoard', 'success');
  });

  // 叠层点击回调：区分原图 sourceRevision 与守护服务当前 boardVersion，收到确认后再更新
  const dClick = api.overlay.onItemClick('artboard.annotations', async ({ target, itemId, sourceRevision }) => {
    const info = await api.canvas.inspect(target);
    if (info.externalOrigin?.provider !== 'artboard' || !info.externalOrigin.containerId ||
        sourceRevision === undefined || info.externalOrigin.sourceRevision !== sourceRevision) return;
    const currentBoardVersion = await api.worker.invoke<number>('getCachedBoardVersion', {
      boardId: info.externalOrigin.containerId,
    }, api.signal);
    await api.worker.invoke('resolveCallout', {
      operationId: crypto.randomUUID(),
      boardId: info.externalOrigin.containerId,
      imageId: info.externalOrigin.itemId,
      expectedBoardVersion: currentBoardVersion,
      calloutId: itemId,
    }, api.signal);
  });

  const dPanel = api.ui.registerPanel('artboard.sidebar', ArtBoardSidebarView);
  return () => { dCmd(); dClick(); dPanel(); api.overlay.clear('artboard.annotations'); };
};
```

---

## 四、接入示例 ②：简单参数插件 vs 复杂 AI 生图面板的分工

- **简单参数类面板**（如选区羽化、快捷导出预设）：直接调用强类型 `api.ui.registerSchemaPanel<SimpleParams>(...)`，宿主自动用 `@sutu/ui-kit` 渲染并内置校验、忙碌态与 `AbortSignal` 取消按钮。
- **复杂多态面板**（如现有 `AIGeneratorPanel`，含多服务商密钥、连接测试、预设管理、并发任务列表与比例自适应）：通过 `api.ui.registerPanel` 组合 `@sutu/ui-kit` 原语（仍禁止新建 `.css`），全链路传递 `assetId` 并绑定 `DocumentTarget` + `snapshotId`：

```ts
export async function inpaint(api: RendererPluginAPI, prompt: string, model: string, signal: AbortSignal) {
const info = await api.canvas.inspect(await api.canvas.activeTarget());
if (info.docKind !== 'canvas' || info.selectionState !== 'ready') return;

const snap = await api.canvas.exportAsset({
  target: exportTarget(info),
  scope: 'selection',
  padding: 128,
  includeMask: true,
});

if (snap.mask?.mimeType !== 'image/raw-r8') throw new Error('Missing selection mask');
const { outputAsset, generationId } = await api.worker.invoke<{ outputAsset: ManagedAssetRef; generationId: string }>(
  'generateInpaint',
  { prompt, model, imageAssetId: snap.image.assetId, maskAssetId: snap.mask.assetId },
  signal,
);

signal.throwIfAborted();
api.signal.throwIfAborted();
const res = await api.canvas.placeExternalImage({
  mode: 'commit_to_snapshot',
  snapshotId: snap.snapshotId,
  assetId: outputAsset.assetId,
  sizeMismatchPolicy: 'fit',
  featherPolicy: 'reuse_mask',
  layerName: `AI · ${prompt.slice(0, 12)}`,
  origin: { provider: 'ai-generator', itemId: generationId, meta: { prompt } },
});

if (!res.ok && res.code === 'STALE_SNAPSHOT') {
  await api.canvas.pinAsset(outputAsset.assetId); // 延长租约，确保历史列表随时可手动重拖入画布
  api.ui.notify('画布或选区已变化，生成结果已保留在历史列表，可手动拖入当前画布', 'warning');
} else if (!res.ok) {
  throw new Error(res.message);
}
}
```
