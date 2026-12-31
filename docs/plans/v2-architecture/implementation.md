# v2 分阶段实施和验收

生产入口仍为 Tauri。隔离原型包括 macOS 开发版与尚未在 Windows 真机运行的 x64 实现。自动通过不批准替换宿主。每轮记录基线提交和未提交内容指纹，按 [Phase 0](./phase-0.md) 分平台验收。

## Mac 自动验证

从仓库根目录执行。需要 Node 22、Corepack、Rust stable（含 Clippy）、Xcode、Playwright Chromium 和 Node-API 头文件。非标准安装可通过 NODE_HEADERS 指定包含 node_api.h 的目录。以下命令只为当前 shell 设置路径。

```sh
mkdir -p artifacts/v2/bin
corepack enable --install-directory "$PWD/artifacts/v2/bin" pnpm
export PATH="$PWD/artifacts/v2/bin:$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH"
pnpm install --frozen-lockfile
pnpm --dir apps/desktop install --frozen-lockfile
node apps/desktop/node_modules/electron/install.js
pnpm v2:verify:mac
```

查看终端打印的 artifacts/v2/macos/提交前缀/verify-随机串/run.json。每条命令独立写日志，失败即停，缺失的命令没有执行。首轮安装和编译需要联网。Tauri 探针在 artifacts/v2/tauri/target 构建独立调试程序，使用独立 HOME、应用标识和本地开发服务器，记录启动响应后结束测试进程，不验证退出落盘。Electron 在独立会话加载 /app，复用现有画布。开发服务器只监听回环地址。不要在这些临时会话中编辑正式作品。

- [x] 快捷键按平台断言。浏览器固定轨迹绘制一笔，核对单条历史，通过工具栏和实际绑定快捷键撤销及重做，比较同一轮的导出图像。浏览器基线不覆盖原生输入。
- [x] 移除 undo、redo 的全局入口，改由挂载画布注册。旧画布卸载不能清除新实例。下一次按 legacy-uses.json 独立迁移历史跳转。
- [x] Tauri 和 Electron 共享 macOS V3 样本、时钟、坐标、笔触状态机。窗口移动和会话心跳按能力启用。Electron 仅实现原生输入和移动通知，存储走 Web 路径，无 .sutu 写会话。不能用于生产文档。
- [x] AppKit 主线程通过 NSView 获取所属 NSWindow，监听同窗口数位板事件。回调只采样并写入 512 项 Rust 环形队列，空转非空时非阻塞通知。每批最多 32 点、最多两批等待 ACK。满时仅合并同指针同映射的相邻拖动，其他溢出、失焦、移动和离开感应区以代次变化及空批次结束旧会话，经既有 proximity leave 收尾。真实设备时仍需排除误触、连续笔触和移动时在途旧点。
- [x] 快照几何和身份判定移至 packages/contracts，独立校验设备、插件代次、过期、外层目标和全景限制。此检查尚未接入真实写事务。

## 第二轮双宿主原型

- [x] 复用共享 crate 的坐标映射、V3、时间校正、WinTab 上下文与轮询线程。Tauri 保留原有命令和队列。Electron 主进程显式传 HWND，核对进程和线程、前台窗口、客户区原点和 DPI，等待驱动开启上下文。失焦和映射改变隔离旧代次，过载取消，窗口身份和映射错误中止。只支持单个绘画窗口，未验多窗口并行。
- [x] 在 Mac 交叉检查 Win64 的共享库、Node-API 桥和测试源码，构建 release staticlib。复现时先安装 Rust 目标 x86_64-pc-windows-msvc。在 crates/sutu-input、apps/desktop/native 分别运行 `cargo clippy --locked --target x86_64-pc-windows-msvc --all-targets -- -D warnings`。再在后者执行 `cargo rustc --locked --target x86_64-pc-windows-msvc --release --lib --crate-type staticlib`。
- [ ] 完整 Windows Tauri 交叉检查缺少 MSVC C 头文件。Windows 实机需构建 DLL、验证加载、驱动不可用、窗口关闭和句柄复用、跨屏 DPI、前后台切换、切换工具与拔插。还需确认驱动阻塞时的退出行为。
- [x] 临时启动器记录原始 V3 样本、笔刷处理点和显示队列提交标记。AppKit 区分普通鼠标、数位板和取消。Electron 批次每点 13 个数，最后一项为未经 V3 修正的驱动时间，零代表缺失。Tauri 同名字段 driver_time_us 可空。合成收笔没有驱动时间。
- [x] 统一微秒时基。每轮保留前后各 16 次 IPC 夹取样本与最小往返误差，保守预留 1 ms 计时精度。macOS 使用开机 uptime。Windows 用两个 QPC 读数夹取 GetTickCount64，扩展 pkTime 回绕并计入粗粒度误差。此估计无法裁决小于测量不确定度的差异。
- [x] 仅在测试启动器注入采样点和显示提交观察器，固定随机种子 17021、默认双笔刷资源、湿边、白底 8192²、短线和长线共 110 笔。保存配置、目标路径、负载的 SHA-256 及实际坐标和时间。首笔通过工具栏撤销和重做，解码 PNG 按 256 行分块核对整图 RGBA。每十笔空闲 2100 ms 启动真实自动保存和 PNG 导出，记录任务返回值及与画点重叠的时间。Tauri 持久化到临时 SQLite，Electron 使用 Web 草稿。不能据此宣称两端持久化成本相等。

### 一次运行两个隔离会话

在仓库根目录使用相应平台的原生构建。Mac 执行 `sh apps/desktop/build-mac.sh`，Windows x64 执行 `node apps/desktop/build-win.mjs`。随后运行 `node scripts/v2/pair.mjs`。先 Tauri 后 Electron，生成 artifacts/v2/pair-随机串/summary.json，关联两个会话原始文件。单独复现用 `pnpm v2:tauri --workload` 或 `pnpm v2:electron --workload`。自动场景从 Tauri 事件或 Electron MessagePort 送入模拟 V3，入口与处理点逐项对照，检查 110 条历史变更。不同浏览器的实际事件调度仍有差异。可用 `node scripts/v2/pair.mjs --audit session-甲 session-乙` 复核已运行的 Tauri 和 Electron 模拟会话。sameInput 比较逐点坐标、压力、倾角、旋转和阶段，不含实际到达时间。sameFirstStrokePixels 单列两个宿主首笔像素是否相同，差异需单独调查。

不要在模拟 V3 上再独立发送不关联的 DOM 笔事件。实测此组合可以产生两条历史，尚需真机核查原生与 DOM 并发路由。曾观察到 Web 草稿准备快照中断首笔、Tauri 后台快照被新编辑取消。自动场景在快照准备完成之后开始下一笔，同时记录实际重叠。保留生产的防干扰和取消逻辑。Web 后台草稿在执行时再次检查画笔活动，单测确认按下时跳过、收笔后允许写入。固定负载运行时由场景独占 Web 空闲计时，防止第二个自动定时器改变负载。仍需独立回归生产自然调度下刻意在快照准备中落笔的情况。

### 本轮 Mac 实测

- [x] 严格检查、两宿主启动与模拟 V3 回放。统一窗口后两端视口 748 × 748，各自 1100 个输入与处理点逐个相符。每端 110 笔历史变化，10 次自动保存、10 次导出成功，分别有 9 次与绘画重叠。各自整图像素在首笔撤销、重做后正确恢复。
- [ ] 相同坐标和压力下首笔跨宿主像素哈希不同。同一宿主的重复回放也可不同。下一步先记录并锁定引擎实际使用的时间增量、随机种子和缩放，再按瓦片定位首个分歧，不能从现有结果推断为宿主渲染错误。另一次 Electron 窗口移动触发隔离后首笔未进入历史，需专门验证启动移动与焦点恢复。

### 真机入口和证据门槛

平台采集器完成前暂缓正式手验。届时运行 `node scripts/v2/pair.mjs --manual`。每个窗口等 Capture ready，Shift+F7 在全新会话创建测试画布，预热 10 笔，Shift+F8 开始正式 100 笔。每组 10 笔中第 1、6 笔轻压起笔画长线，其余快速短线，正常收笔。看到 Pause 等到 GO，最后一组等到提示 Shift+F9 后按键保存，确认终端打印 ingress 文件，再关闭当前会话。独立复现使用 `pnpm v2:tauri --manual` 和 `pnpm v2:electron --manual`。另开临时会话验证失焦、移窗、跨屏、收笔和退出。禁止打开个人画稿。超过 150000 点整轮无效。目标路径哈希不证明手绘轨迹一致，仍须审计实际轨迹和驱动设置。

外部平台导出 JSON 保留 Phase 0 的 environment 和 counters。另需 traceId、physicalTablet 为 true、synthetic 为 false、ingressHash 为原始紧凑入口 JSON 的 SHA-256，build 为提交号。environment 中补齐字符串 osVersion、displayScale、powerMode、pixelFormat、resourceHash（scripts/v2/evidence.mjs 的 resources(profile) 紧凑 JSON 的 SHA-256）。逐帧 displays 每项含 event 为 present、synthetic 为 false、正整数 frameId。macOS 的 presentSource 为 Metal-presentedTime，使用已呈现 drawable 的 presentedTime 秒值。Windows 为 ETW-Displayed，提供 finalState 为 Presented、displayedQpc 和 frequency。仅列实际参与关联的帧。

links 按每笔 down、中间 move、up 排列，每项含 windowId、generation、bufferEpoch、strokeId、seq、pointerId、driverRawUs、pointIndex（从零开始）、submitId、frameId、synthetic 为 false 及 basis 为 first-visible-content。必须由外部跟踪证明该帧首次包含该输入。收笔允许无新笔刷点。关联失败、未校准、时钟漂移、混源和不完整负载均拒绝。夹具见 scripts/v2/evidence.test.mjs。

```sh
node scripts/v2/join-present.mjs tauri-ingress.json tauri-trace.json > tauri.json
node scripts/v2/join-present.mjs electron-ingress.json electron-trace.json > electron.json
pnpm v2:pen tauri.json electron.json
```

- [ ] 仍缺 WKWebView 和 Chromium 合成器到实际 drawable 或 ETW 显示帧的可审计内容关联与平台导出器。当前仅解析外部显示记录，脚本不能鉴别伪造的来源。Tauri 窗口身份需由外部跟踪提供。performance.mark、GPU 完成与 rAF 均不证明 Present。真实数位板、实际呈现、两平台九项分位数和主观手感全部未测。保留 Tauri，禁止据模拟数据放行。
- [ ] 独立验证格式核心，先消除 abr-wasm 对 src-tauri 的四处源码引用，再评估 Cargo workspace。保持 ABR 快照及 PSD/ORA 路径、字节、回环测试。
- [ ] 独立实现文档串行仲裁、临时瓦片提交与失败回滚、设备丢失恢复及 WAL 关闭。随后分别验证 AI 控制面和权限、插件撤销与 UI 原语。调色精度另测。外部 ArtBoard 服务及插件按联动文档独立交付，不进入当前原型。
