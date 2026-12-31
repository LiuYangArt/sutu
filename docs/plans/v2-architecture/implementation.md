# v2 分阶段实施和验收

生产入口仍为 Tauri。当前分支只在 macOS 开发环境提供隔离原型。自动通过不批准替换宿主。每轮记录基线提交和未提交内容指纹，按 [Phase 0](./phase-0.md) 分平台验收。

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

## 输入诊断与真实呈现门槛

分开运行 `pnpm v2:tauri --manual` 和 `pnpm v2:electron --manual`。先执行上面的原生构建。仅在临时画布，按相同配置新建 8192 × 8192 文档、开启双笔刷与湿边，预热 10 笔。Shift+F8 开始诊断，轻压起笔、连续长线、快速短线、正常收笔，至少 100 笔。每十笔启动一次 PNG 导出，记录自动保存与导出实际重叠。Shift+F9 保存，终端打印 ingress-*.json。另开诊断轮验证移窗、失焦、跨屏、抬笔及退出。超过 150000 点会标记 overflow，整轮无效。诊断数据含坐标、压力与时间，留在本机。

采集器只记录 Renderer 入口，可能含合成收笔。hostUs 为系统时钟，deviceUs 可能经过校正，receivedUs 为页面相对时间。三者均不可直接当作驱动到呈现延迟。自动冒烟记录明确标 synthetic。当前没有平台级真实呈现导出器，不应要求用户现在跑正式硬件验收。

后续平台导出器必须输出一个 JSON，environment、counters 遵循 Phase 0，另需以下字段。保留原始跟踪，人工复核关联依据。分析脚本不验证数据来源真伪。

- calibration 包含 traceId、method、maxErrorUs。所有输入和帧须校准到同一单调微秒轴。
- inputs 每条包含 event 为 driver、traceId、正整数 windowId、generation、strokeId、seq，以及 source、phase、driverUs。按采集顺序保留预先约定的全部采样点。
- frames 逐点给出相同四元身份和 traceId，event 为 present，附 frameId、presentUs、basis（首个实际包含该点的帧的关联依据）。多个点允许同帧。只到 GPU 完成、缺失或重复关联均失败。

```sh
node scripts/v2/join-present.mjs tauri-trace.json > tauri.json
node scripts/v2/join-present.mjs electron-trace.json > electron.json
pnpm v2:pen tauri.json electron.json
```

- [ ] 先补 Windows 绑定。复用现有 WinTab 专线程，主进程显式传 HWND，校验窗口存活、焦点和代次，禁止回退前台窗口。等待线程确认成功打开上下文后才声明可用。当前 Electron 遇非 macOS 直接退出。
- [ ] 接入两个宿主的真实驱动时间、窗口代次、点到实际呈现帧映射、时钟校准和不可匹配清单。固定同机显示参数、预设、资源与轨迹哈希、自动保存和后台导出负载，逐笔核对混源、漏笔、粘笔及历史和像素。双平台九项分位数均无退化，再评估扩大迁移。
- [ ] 独立验证格式核心，先消除 abr-wasm 对 src-tauri 的四处源码引用，再评估 Cargo workspace。保持 ABR 快照及 PSD/ORA 路径、字节、回环测试。
- [ ] 独立实现文档串行仲裁、临时瓦片提交与失败回滚、设备丢失恢复及 WAL 关闭。随后分别验证 AI 控制面和权限、插件撤销与 UI 原语。调色精度另测。外部 ArtBoard 服务及插件按联动文档独立交付，不进入当前原型。
