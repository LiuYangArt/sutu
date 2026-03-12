# Web Tiling Preview 初始化误判与 Cloudflare 噪音排查记录

## 日期
2026-03-12

## 问题描述

用户反馈 `sutupaint.com` 的 Cloudflare 线上版本存在两组现象：

1. 浏览器控制台出现多条 `Permissions-Policy` 相关 warning，以及 `beacon.min.js net::ERR_BLOCKED_BY_CLIENT`。
2. `tiling preview` 在 `1024 x 1024` 这类本应正常的画布尺寸下也无法开启，并弹出“当前设备无法为这个画布尺寸开启 GPU 平铺预览”。

同一台机器访问本地 Web 版 `http://localhost:1420/` 时，这两个现象都不明显，说明不能直接把问题归因到“设备不支持”或“代码逻辑本身一直有 bug”，而要先拆分：

- 哪些是线上环境注入的控制台噪音；
- 哪些是真正影响功能的回归。

## 直接结论

这次线上问题实际由两部分组成：

### 1. 真正的功能回归：tiling preview 支持判定存在初始化时序漏洞

`Canvas/index.tsx` 会根据 `GPUContext.getInstance().limits?.maxTextureDimension2D` 来判断当前画布是否支持 GPU tiling preview。

但旧实现把这个判断包在 `useMemo([width, height])` 里。结果是：

1. 首次渲染时，WebGPU 还没初始化完成，`limits` 还是 `undefined/null`；
2. `evaluateGpuTilingPreviewSupport()` 因缺失 limits 而按 fail-closed 返回 `unsupported`；
3. 后续即使 GPU 初始化完成并拿到了真实 `maxTextureDimension2D`，由于 `width/height` 没变，这个 `useMemo` 不会重算；
4. UI 和运行时就持续把当前画布误判成“不支持 tiling preview”。

这解释了为什么本地 dev 有时不容易复现，而线上 prod 更容易稳定复现：两者的初始化/调度时序不同，prod 更容易先完成首屏渲染，再完成 GPU 初始化。

### 2. 控制台噪音：Cloudflare 在线上 HTML 中额外注入了脚本

排查线上页面响应后发现：

1. 仓库本地构建产物 `dist/index.html` 不包含 Cloudflare beacon 或 challenge 脚本；
2. `https://sutupaint.com` 在线返回的 HTML 额外包含：
   - `https://static.cloudflareinsights.com/beacon.min.js`
   - `/cdn-cgi/challenge-platform/scripts/jsd/main.js`

因此截图中的：

- `beacon.min.js net::ERR_BLOCKED_BY_CLIENT`
- 多条与 `Permissions-Policy` 相关的 warning

更接近 **Cloudflare 注入脚本 + 浏览器扩展/隐私拦截** 带来的噪音，而不是仓库业务代码直接造成的功能失败。

换句话说，这些 warning 需要单独看待，不能把它们当成 tiling preview 失效的根因。

## 根因分析

### 1. fail-closed 判定本身没错，错在没有跟随 limits 就绪重算

之前为避免大画布把 GPU display surface 配到非法尺寸，`evaluateGpuTilingPreviewSupport()` 对缺失 `maxTextureDimension2D` 的情况返回 `unsupported`，这条策略本身是合理的。

真正的问题在于：

- **缺失 limits 的“初始化中”状态**
- **真实不支持的最终状态**

被旧实现混在了一起，而且初始化完成后没有触发重新计算。

### 2. 本地与线上行为差异来自初始化窗口，而不是画布尺寸差异

用户给出的 `1024 x 1024` 画布尺寸远低于常见 `8192` 上限对应的 `2730 x 2730` 可预览阈值，因此不符合“真实超限”的画像。

这一步很关键：如果只盯着 toast 文案，容易误以为是之前“大画布超限”问题的回归；但尺寸证据已经表明，这次更像是“支持性被过早判死”。

### 3. 部署站点被注入的脚本会放大误导，但不会解释功能拦截

Cloudflare 注入脚本会把控制台噪音叠加到业务问题旁边，视觉上很像“线上环境有一堆安全策略错误导致 WebGPU 失效”。

但从证据链看：

1. 业务代码里没有主动注入这些脚本；
2. 页面功能 toast 直接来自本地代码里的 tiling preview runtime gate；
3. 触发 gate 的根因是前端判定缓存没有跟随 GPU limits 更新。

## 修复方案

### 1. 让 tiling preview 支持判断显式依赖 GPU limits

在 `src/components/Canvas/index.tsx` 中：

1. 先读取 `GPUContext.getInstance().limits?.maxTextureDimension2D`；
2. 再把它纳入 `useMemo` 的依赖数组；
3. 这样当 WebGPU 初始化完成后，支持判断会立刻重算，UI 也会从“初始化期的保守拒绝”恢复到真实设备能力。

### 2. 补一条回归测试，锁住“后到达 limits”场景

在 `src/components/Canvas/__tests__/tilingPreviewGpuWiring.test.ts` 中补充断言，确保源码包含：

1. 单独读取 GPU max texture dimension；
2. `evaluateGpuTilingPreviewSupport()` 使用该值；
3. `useMemo` 依赖数组包含该值。

这条测试虽然是源码级 wiring test，但足够防止未来再次把初始化时序漏掉。

## 验证结果

已通过：

```bash
pnpm -s vitest run src/components/Canvas/__tests__/tilingPreviewGpuWiring.test.ts src/components/Toolbar/__tests__/BrushToolbar.test.tsx src/gpu/tilingPreviewLimits.test.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --paths "src/components/Canvas/index.tsx,src/components/Canvas/__tests__/tilingPreviewGpuWiring.test.ts" --json
pnpm build:dev
```

验证结论：

1. 代码修复后，tiling preview 的支持判断会在 GPU limits 就绪后重算；
2. 之前的大画布 fail-closed 保护仍然保留；
3. 生产构建可正常产出；
4. Cloudflare 注入脚本仍会存在，但它们不再被误认为 tiling preview 失败的主因。

## 经验教训

1. 任何依赖设备能力的 runtime gate，都要区分：
   - 初始化中尚未拿到能力；
   - 最终确认不支持。
2. `fail-closed` 只能防越界，不能直接等价成“最终状态”；若能力是异步拿到的，判定必须可重算。
3. 线上控制台噪音必须先做归因分层：
   - 仓库代码产物；
   - 平台/CDN 注入；
   - 浏览器扩展拦截。
4. 当“本地没问题、线上有问题”时，要优先检查：
   - 构建模式差异；
   - 初始化时序差异；
   - 运行环境注入，而不是先假设业务逻辑完全不同。

## 后续 guardrail

1. 后续新增任何依赖 `GPUContext.limits` / `adapter.features` 的 UI gate 时，必须显式确认该判定会在能力就绪后重算。
2. 若继续保留 Cloudflare Web Analytics，调试线上控制台问题时应先把注入脚本识别为“平台噪音源”，避免误导排查。
3. GPU 相关开关的回归矩阵，除了“大画布超限”外，还要补“中等画布 + 慢初始化”这一类时序样本。
