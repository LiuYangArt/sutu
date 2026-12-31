# Windows 大画布选区清除验证

2026-12-31，HomePCWS，基于 e48c9edd 的本地未提交修改。对应 [执行计划](2026-12-31-large-canvas-delete-selection-performance-plan.md)。本文补充云端 CPU 记录。

## 启用范围

- Phase 0 在 Windows 跑过独立 CPU 微基准。6000² 的 4、6、9 块基线 P95 依次为 122.8、125.8、138.3 ms，局部处理为 4.8、11.2、10.7 ms。4000² 分别为 56.8、54.2、64.1 和 5.1、10.5、5.3 ms。Chromium 143，无键盘与合成，不能直接与下表比较。
- Phase 1 区域快照、顺序等待、局部上传和撤销重做可用。羽化保留原点及整幅临时画布，以保持低 Alpha 的 Canvas 舍入。填充暂存块上限 1024²，仍有整幅临时画布成本。
- Phase 2 只对二值蒙版和明确的紧凑全选开放。在现有工具允许 GPU 历史、可见活动层基线有效、无冲突、蒙版及图块可用、历史额度充足时启用。select 工具沿用 CPU，画笔及套索等遵循原策略。若 GPU 权威图块丢失则拒绝读旧 CPU 数据。
- 部分覆盖候选未通过。首次清除导出坐标 (21,13) 的 G 通道参考值 255、实测 128，最大通道差 197。生产入口拒绝该分支。硬边和全选通过三次清除、三次撤销、三次重做，每步检查导出、回写和黑白底合成。1511×1513 样本含右下残块、孔洞和低 Alpha。

## D1 热路径

Chrome 159.0.8154.113 无头 /app，NVIDIA Blackwell 硬件 WebGPU，1280×720，缩放 0.5556，三层合成，活动层黑色，brush，历史 256 MiB。1000² 选区分别从 (512,512)、(500,512)、(500,500) 开始。每组 5 次预热和 30 次采样，保持蒙版，每次撤销、追平并清空测试历史。P50/P95 取第 15/29 个有序值，单位 ms。提交计至清除后图层合成中的首次 GPUQueue.submit，追平计至末块写回，含 400 ms 防抖。未测物理呈现。

| 画布 | 块 | 提交 P50/P95 | 追平 P50/P95 | 双向历史 MiB |
| --- | --- | --- | --- | --- |
| 6000² | 4 | 1.4/1.6 | 407.6/420.1 | 8 |
| 6000² | 6 | 1.4/2.0 | 421.6/435.3 | 12 |
| 6000² | 9 | 1.4/1.6 | 439.2/452.4 | 18 |
| 4000² | 4 | 1.4/2.8 | 410.0/412.2 | 8 |
| 4000² | 6 | 1.4/1.6 | 423.2/429.4 | 12 |
| 4000² | 9 | 1.4/1.9 | 438.5/452.2 | 18 |

180/180 命中 GPU，提交前读回、图层 CPU 快照和整层上传计数均为 0。每组首次 R8 上传 1,024,000 字节，热样本重复上传为 0。后台按整块 RGBA8 估算分别 4、6、9 MiB。6000² 观测窗口最长任务 55 ms，4000² 未记录长任务，包含撤销等操作，不能单独归因于 Delete。另测三组即时回放和边界，合成缓存未命中增量为 4、6、9，历史前缀和本地化标签有测试覆盖。

## 其他验收

- D2 1500² 套索羽化 24 px，120 ms 间隔和无等待连按三次。两组均回退 CPU，边缘 Alpha 134 → 166 → 206 → 255，重做逆序一致。
- D3 临时页面开启已有笔刷免回读开关，真实鼠标输入产生 6 个待回写块，800² 清除写 4 块。内外采样 Alpha 分别为 0/127，撤销 127/127，重做 0/127。恢复 PNG 解码、图层 Alpha、切 CPU 后回放通过。另测旧回写失效、并集、分片中撤销和追平后重做。
- D4 稀疏层全选和满层全选已测。6000² 满层 144 块需 288 MiB，超过预算走 CPU，末像素清空后撤销恢复。另测待填充背景、工具禁用、单次与剩余额度不足、保留旧历史。
- D5 未分配与已分配透明层、局部透明、驱逐恢复、锁定拒绝、隐藏清除后重显通过。
- D6 命令及运行时测试覆盖异步构建、替换、自动填充、换层换文档、锁定与浮动 Move 落地。部分用替身验证。
- D7 捕获失败、失效目标、发布失败、强制回写失败、预览重绑、已有 pin、异常缺块和隔离设备销毁均有测试。设备销毁验证的是拒绝后续写入，未证明突发硬件故障能恢复丢失的显存内容。

未测原生 Tauri 工程保存重开、真实屏幕、macOS、峰值显存和临时内存。没有找到独立魔棒入口。D2–D7 是功能用例，未做所有条件的延迟分布。

## 复现

专项 17 文件 157 项通过。两套完整验证各 2241 通过、1 跳过、8 待办，Windows Clippy 通过。ESLint 有 126 条警告，文件大小检查有警告，Vite 独立输出构建通过并有大包提示。

```powershell
node scripts/run-selection-clear.mjs binary
node scripts/run-selection-clear.mjs partial
node scripts/run-selection-gpu.mjs binary
node scripts/run-selection-gpu.mjs full
node scripts/run-selection-gpu.mjs faults
node scripts/check-selection-app.mjs rect
node scripts/check-selection-app.mjs
node scripts/check-selection-app.mjs stroke
node scripts/bench-selection-app.mjs 6000
node scripts/bench-selection-app.mjs 4000
pnpm verify:standard
pnpm verify:strict
```

独立运行 `node scripts/run-selection-gpu.mjs partial` 复现候选门槛失败。故障脚本中的 missing pending 和 CPU 对照中的 injected history failure 是主动注入。
