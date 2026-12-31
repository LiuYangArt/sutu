# Sutu v2 · Phase 0 验证清单

**当前决策**　可以开展隔离原型。先留存 Tauri 行为证据，再评估扩大迁移。Windows 和 macOS 的驱动到 Present 证据均待采集，自动测试通过不能解除这一条件。原型、插件和 ArtBoard 服务的设计分别见[主架构](./sutu-ai-native-architecture.md)、[SDK](./sutu-plugin-sdk-draft.md)、[联动方案](./artboard-sutu-integration-plan.md)。

## 开发时先找用户动作

从仓库根目录运行。每次抽取一个行为，改前、改后用同一份输入。变更需求与保行为重构分开验收。脚本退出失败、跳过、缺设备、缺证据分别记录。禁止用缺失的基线批准迁移。

| 用户动作或风险 | 现有命令 | 能证明什么 | 仍需实机或宿主验证 |
| --- | --- | --- | --- |
| 落笔、抬笔、失焦、退出 | `pnpm verify:v2` | V3 路由、入口、收笔、退出回归，含下列边界和契约测试 | 数位板、窗口移动、显示延迟 |
| 画笔、橡皮、缩放、导出 | `pnpm test:e2e:nightly` | 浏览器中实际操作与 PNG 下载 | 原生输入、桌面文件写入 |
| 变换、撤销、跨瓦片像素 | `pnpm exec playwright test -c playwright.gpu-stress.config.ts` | 有真实 GPU 时复查像素、变换、闪烁和大画布 | 核实适配器，不能把软件渲染记作真机 |
| 打开、保存 PSD / ORA | `pnpm v2:formats` | 共享核心 path/bytes 与 roundtrip | 大文件、实际工作区恢复 |
| 导入 ABR 笔刷 | `pnpm v2:abr` | 固定 ABR 桌面与仓库 WASM 快照相等，缺前端产物先构建，覆盖跳过变量 | 改动 WASM 源码后需先更新生成物 |
| 生成后切画布、裁切后回贴 | `pnpm verify:v2` | 编译三段 SDK 示例，检查版本拒写模型与仿射计算 | 真正的事务、设备丢失、网络重试 |
| 数位板手感 | `pnpm v2:pen <tauri.json> [electron.json]` | 校验外部采集数据，输出每阶段分位数；双文件模式遇退化退出失败 | 不自动采集 Present，不识别伪造记录 |

## 第一个实机场景 dual-wet-8k-v1

1. **固定环境**。每个平台各自比较同一台机器、同一块数位板与驱动、GPU、系统版本、刷新率、显示缩放和电源模式。用隔离的临时工作区、独立构建、相同 8192 × 8192 文档与像素格式。记录提交号和工作区差异。Tauri 与 Electron 分开运行，关闭调试录屏、调试读回和无关负载。
2. **固定输入和负载**。保存同时开启双笔刷与湿边的完整笔刷配置、纹理、随机种子、轨迹及时序，分别记录资源、轨迹和负载脚本哈希。先预热 10 笔，正式至少 100 笔，建议多轮，每轮重置文档。轨迹包含轻压起笔、连续长线、快速短线与正常收笔。固定每 10 笔触发一次后台 PNG 导出，自动保存打开并从日志确认和绘制重叠。两端负载次数、采样策略和每笔样本数一致。
3. **入口自检**。Windows 请求及实际后端均为 `wintab`，macOS 均为 `macnative`。从启动响应取请求与实际后端，逐样本复核来源，窗口移动隔离须生效。禁止把浏览器 PointerEvent、合成画笔或调试 native_pump 当作原生链路。用 `node scripts/debug/analyze-tablet-trace.mjs --file <trace.ndjson>` 查漏笔、粘笔及混源，用 `node scripts/debug/analyze-tablet-pipeline-lag.mjs --file <trace.ndjson>` 定位分段问题。
4. **采集时间线**。按窗口代次、笔触、点序号关联原生采集、消费、GPU 提交、呈现帧。将原生与渲染进程时钟校准到同一单调微秒轴，记录校准误差和帧对应依据。首笔取 down 到首个包含笔迹的 Present，连续取固定 move 到首次呈现该点的帧，收笔取 up 到包含最终提交的帧。允许多个点同帧，不能删除慢样本。无法匹配的帧单列未测。当前 [Profiler](../../../src/benchmark/LatencyProfiler.ts#L60) 只到 GPU 完成，现有输入日志不足以生成 Present 数据。仍需对接平台呈现跟踪与关联导出器。
5. **行为对照**。另跑无计时的确定性回放。保留最后一笔前、提交后、撤销一次、重做一次的历史深度、图层元数据和显式导出结果。单笔只新增一条历史，撤销恢复前图，重做恢复后图。按平台和色域冻结可接受误差再比像素。跨版本像素差异、手感和用户观察分别报告。禁止在实时绘画热路径增加 GPU 回读。
6. **判定**。缺一端、缺 Present、切错后端、混源、粘笔或漏笔均不能批准。脚本按最近秩计算 down、move、up 的 P50/P95/P99，九项都不得高于各自平台同条件 Tauri 对照。保留每轮原始结果，遇噪声先重复整轮并解释，不能选最好的一轮或合并不同设备。项目 12 ms 目标另列追踪，不用平均值替代对照。

证据建议放在 `artifacts/v2/<platform>/<build>/<round>/`，包括原始跟踪、校准记录、工作负载、导出图、差异图与 JSON。下面只展示结构，单笔样例会被样本数检查拒绝。按采集顺序写入，笔触编号为唯一字符串。对照文件只将运行时改为 electron 并填写对应构建及真实观测。

```json
{
  "environment": {
    "scenario": "dual-wet-8k-v1", "runtime": "tauri", "build": "<commit+diff>",
    "platform": "windows", "machine": "<host+os+scale>", "gpu": "<adapter+driver>",
    "tablet": "<model>", "driver": "<version>", "refreshHz": 120,
    "requestedBackend": "wintab", "activeBackend": "wintab",
    "clock": "monotonic-us", "endpoint": "present", "presentSource": "<trace provider>",
    "width": 8192, "height": 8192, "dualBrush": true, "wetEdge": true,
    "autoSave": true, "backgroundExport": true,
    "presetHash": "<digest>", "trajectoryHash": "<digest>", "loadHash": "<digest>"
  },
  "counters": { "expectedStrokes": 1, "missingStrokes": 0, "stuckStrokes": 0, "mixedSources": 0 },
  "samples": [
    { "strokeId": "1", "phase": "down", "source": "wintab", "driverUs": 1000, "presentUs": 9000 },
    { "strokeId": "1", "phase": "move", "source": "wintab", "driverUs": 11000, "presentUs": 19000 },
    { "strokeId": "1", "phase": "up", "source": "wintab", "driverUs": 22000, "presentUs": 30000 }
  ]
}
```

## 架构检查与拆分次序

| 范围 | 已自动检查 | 迁移时的收口条件 |
| --- | --- | --- |
| 运行环境 | `pnpm check:v2` 按文件限制平台层外的既有环境判断和全局回调 | 先抽平台能力，再改数位板、窗口、心跳。对每种宿主验证实际能力 |
| 画布全局入口 | [旧入口用量](../../../scripts/v2/legacy-uses.json) 含 12 个脚本和 5 个 E2E 的画布调用 | 先固定旧结果，新的测试驱动与产品共用入口；替换一个调用方就下调对应额度。最后删除全局导出 |
| 格式核心 | 原有 Tauri Core 扫描加共享 crate 桌面/GPU 引用检查，限制 WASM 跨目录引用 | 迁完 ABR、导入和笔刷契约四条源码引用，再合并 Cargo workspace |
| 引擎和插件 | 检查直接静态导入、字面量动态导入、业务 CSS 与原生 range | 禁止引擎和契约依赖 React、插件直连引擎。后续加跨包依赖图、GPU 读回审计及 UI 沙盒 |
| 写入仲裁 | SDK 编译与独立判定样例 | 宿主接入时复用同一组用例，增加准备中失败、丢设备、退出、旧插件代次写入。分别验证文档、历史及持久化结果 |
| ArtBoard | 补丁坐标示例 | 同 ID 重试只创建一次，旧版本冲突保留未提交修改，断线补拉，服务端确认后再隐藏批注 |

检查器按文件和符号计数，字符串与注释也可能命中，不能证明不存在间接依赖。按实际迁移删减清单，禁止整表刷新来消除报错。前端或脚本改动跑 `pnpm verify:standard`，合并仍按项目严格验证执行。PR 的[专项工作流](../../../.github/workflows/nightly-tests.yml)按路径选择 Web 与格式任务，手动触发跑全部。真实 GPU 工作流保留人工触发，独立报告双端数位板结果。

方法参考 [Lauren Tan 的分享](https://www.youtube.com/watch?v=O_zcc6Xl12g&t=127s)、[pstack 重构流程](https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/poteto-mode/playbooks/refactoring.md)与[真实应用验证](https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/create-verification-skill/SKILL.md)。优先复用现有脚本，把重复纠错转成可执行检查。无需安装 pstack。
