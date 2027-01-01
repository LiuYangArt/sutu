# Tauri 合并候选

从 master cabceb01 单独提取 21b1f39 的生产功能，首个源码提交 bd7f99f6。保留默认 Tauri、V3 输入、共享格式和 WASM、文档事务与历史、草稿恢复、受控本地图像置入、颜色与面板。保留原有笔输入基线依赖的离线证据校验，排除 Electron、双宿主采集、外部画板协议和 R24 以后的实验。根 Cargo.lock 锁定工作区，产物仍在 src-tauri/target。测试宿主仅由 phase0-probe 构建，正式构建不启用。

共享 Cargo 工作区声明 Rust 1.87，匹配锁定的 zune-jpeg 依赖下限与整数 is_multiple_of API。未在 1.87 实编。Mac 使用 1.93.1，Windows 托管 stable 首轮为 1.100.1。保留 -D warnings 和 ABR 浮点无序比较语义。ICC 表长度由已校验的条目数乘 12 得到。

## Mac 复验

- pnpm install --frozen-lockfile 后运行 pnpm exec tauri build --no-bundle。默认发布构建成功，不启动正式资料目录。
- pnpm verify:v2 通过 452 项。pnpm verify:strict 通过 2477 项（含 2 项候选诊断测试），跳过 2 项，待写 8 项。pnpm test:e2e:nightly 通过 9 项。
- pnpm v2:formats 通过 43 项，pnpm v2:abr 通过。cargo test --locked -p sutu-input --lib 通过 31 项。cargo test --locked -p sutu --lib 通过 105 项，忽略 1 项。
- node scripts/v2/acceptance.mjs --functional 在干净的 bd7f99f6 上通过六步，含生成色卡、逐次授权、像素撤销重做、图层恢复、软打样和设备故障注入。结果写入 artifacts/v2/functional-*/summary.json。注入不能证明真实设备失效恢复。

## Windows 验收条件

只有推送 v2/tauri-merge-candidate 才触发 tauri-candidate.yml。以相同提交的两个 Windows 作业都成功为前提。回归使用正式配置。便携版在临时检出中同步独立应用名、标识、配置目录和临时文件前缀，拒绝继承数据库及 WebView 等重定向。首轮 da4a9b19 在工作区出现后请求退出，30 秒内未正常关闭，未上传。后续仅在独立便携版记录固定状态，不写入图像、路径或原始错误。等画布加载和 PNG 导出接口就绪后请求正常退出，验证新工作区、WebView 目录以及未创建正式路径，并从原库只读校验完整性、恢复头、图层数量和像素数据。通过后 Actions 将 EXE 和 identity.txt 打入 ZIP。用 Get-FileHash 核对解压后的 EXE。

目录检查不覆盖企业策略、目录链接或用户主动指定的外部文件。隔离无法确认时仅在干净账户或虚拟机使用生成素材。不得打开真实画稿。手验只需确认数位板压感、倾角、移窗切焦后的首笔和收笔、大画布手感、保存重开与退出提示。实笔、显示器校准和实际 Present 未测。Electron 替换仍关闭，另行评估。

第二轮 c3aa4156 的托管会话可交互，窗口响应、画布接口就绪、保存、进程正常结束和 1920×1080 单层恢复点检查通过。该提交的 Windows 严格检查仍因 WinTab 两处取模表达式失败，不交付该包。后续使用等价的 u64::is_multiple_of，保留 20 和 100 次循环间隔，并提前单检 Windows 输入库。

已知像素验证使用独立的 pnpm v2:patch:build 和 node scripts/v2/reopen-pixels.mjs。生成 256×256 蓝色底图，写入九个非对称标记，跨过日志预算后中断测试进程并重开原 profile。中断前后各比较完整 262144 字节与固定图案及恢复层。它与便携版正常退出是两项独立验收，不向 ZIP 打入测试功能，不代表真实断电。

178e9917 的 Windows 原生测试、Clippy 和独立 ABR 对照均通过。严格套件中同一 ABR 测试耗时 5471 ms，超过通用的 5000 ms。该跨语言用例需启动 Cargo 并比较 WASM 与桌面快照，单独采用既有 v2:abr 的 900000 ms 上限，保留全部断言和其余测试的超时。Windows 像素重开与严格检查均须通过。

594f343d 的 Windows 严格检查通过 2477 项，独立测试进程未在 90 秒内完成首次标准流握手。没有证据表明当时已开始绘制。Windows 工作流改用 node scripts/v2/build-patch.mjs --restart 后接 node scripts/v2/restart-host.mjs。该测试宿主只执行内置固定场景，在隔离临时目录单向写出阶段记录，校验原数据库文件身份、恢复头与图层，以及中断前后全量像素。标准流入口仍用于 Mac 完整套件。便携版不编译上述测试入口。

3df36eb2 的托管日志显示原生窗口导航到 file:///D:/…/patch-dist/，未进入前端。将夹具 frontendDist 改成相对 src-tauri 的 ../artifacts/v2/tauri/patch-dist，使 Windows 盘符不再被识别为 URL。测试驱动检测到 file: 导航即拒绝。正式配置不受影响。
