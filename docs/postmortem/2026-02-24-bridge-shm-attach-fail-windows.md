# Blender Bridge SHM 在 Windows 首帧 attach 失败复盘（2026-02-24）

**日期**：2026-02-24  
**状态**：已修复并回归通过  
**影响范围**：
1. `PaintBoard`（Rust bridge runtime）
2. `sutu_blender_bridge`（Blender 插件传输层）

## 1. 现象

在 Windows 环境中，握手阶段显示 `transport=shm`，但点击 `Start Stream` 后立即断会话并回退 `tcp_lz4`。  
Blender 侧日志核心报错：

1. `E_SHM_ATTACH_FAIL`
2. `failed to attach shared memory ring ... os error 2`
3. 随后出现 `socket 已被对端关闭`

表现为：

1. SHM 不可持续工作
2. 会话进入 `recovering`
3. 回退到 TCP 后可正常传图

## 2. 根因结论

本次是“跨实现共享内存语义不一致”问题，不是业务逻辑或像素数据问题。

### 2.1 主因：Windows 下 SHM 打开策略不兼容

Rust 端使用 `shared_memory-rs` 打开映射时默认按“本 crate 管理的 mapping（带持久化文件语义）”路径处理。  
Blender 端使用 Python `multiprocessing.shared_memory` 创建的是 raw named mapping。  
在 Windows 上，Rust 若不启用 `allow_raw(true)`，会在 `open()` 路径报 `os error 2`（找不到可打开对象）。

### 2.2 次因：会话切换窗口的可观测性不足

初版日志只在 Blender 侧看到 `socket 已被对端关闭`，无法直接知道关闭原因。  
导致排查初期误以为是 ring 名称、slot 编号或采集路径错误。

### 2.3 次因：重连时旧消息残留风险

重连前发送队列未清理，存在旧会话消息污染新会话的风险，放大了“降级后仍异常”的不确定性。

## 3. 修复项

### 3.1 Rust：开启 raw mapping 打开能力（Windows）

在 `transport_shm` 的 Windows 打开路径启用 `allow_raw(true)`，用于兼容 Python 创建的 named shared memory。

### 3.2 Rust：增强 SHM 失败诊断

1. 失败消息补充 `ring/w/h/stride/slot` 维度信息  
2. SHM 读取失败时先发协议 `Error` 给 Blender，再断会话  
3. 保留会话级 fallback 机制（`E_SHM_ATTACH_FAIL` -> 30s cooldown -> 优先 tcp_lz4）

### 3.3 Blender 插件：增强日志与稳定性

1. 打印 ring 生命周期日志（ready/retired）  
2. 打印每帧 `frame_meta(shm)` 关键字段  
3. 会话断开后清空发送队列，避免旧消息污染重连会话  
4. ring 切换时增加短暂保活窗口（2s），降低切换窗口 attach miss

## 4. 证据链（关键日志）

本次最终闭环依赖以下三条日志联合判断：

1. `shm ring ready name=... slot_size=...`
2. `shm frame_meta frame_id=... slot=... ring=...`
3. `failed to read shm slot ... from ring=...: ... os error 2`

若 1/2 存在且 3 报 `os error 2`，可直接判定为“读取端打开策略不兼容”，而非采集/像素链问题。

## 5. 回归结果

### 自动化

1. `cargo check --manifest-path src-tauri/Cargo.toml --lib` 通过
2. `cargo test --manifest-path src-tauri/Cargo.toml bridge` 通过
3. `pnpm -s typecheck` 通过
4. `pnpm -s test -- tests/features/blender-bridge-v2-rust-native-protocol-auto-manual.feature.ts` 通过

### 手工

Windows 下验证通过：

1. 握手后保持 `transport=shm`
2. 连续 `frame_meta(shm)` 正常推进
3. 画面可持续传输，无首帧即断开

## 6. 经验与防回归

1. 跨语言/跨 runtime 的 SHM 实现，必须先验证“对象命名 + 打开语义”兼容，再做上层协议调试。
2. 对“会话断开”类故障，必须把服务端根因通过协议回传客户端，不能只靠 socket 异常文本。
3. SHM/ring 切换属于高竞态区，必须有短暂保活或版本化策略，避免 in-flight meta 命中已销毁对象。
4. Bridge 关键日志应保持结构化最小集：`session_id/frame_id/transport/ring/slot/fallback_reason`。

## 7. 后续优化追加（2026-02-24 晚）

### 7.1 新增结论

1. `SHM attach fail` 修复后，主性能瓶颈已从“传输路径不稳定/反复降级”转移到“采集与前端合成”。
2. 让 Sutu 主动下发目标画布尺寸（heartbeat hint）并由 Blender 自动缩放，明显降低了 Rust 侧 resize 成本。
3. “首帧先发后拿 hint”会导致第一拍尺寸不一致；应改为“拿到 hint 再发首帧”。

### 7.2 本轮补丁

1. 协议层：heartbeat 增加可选 `targetWidth/targetHeight`。
2. Sutu 运行时：支持主动设置 stream target（启动后与画布尺寸变化时同步）。
3. Blender 插件：
   1. 接收并缓存 heartbeat hint。
   2. 无 hint 时不发送首帧（等待服务端目标尺寸）。
   3. 推流尺寸改为全自动：按 hint 缩放，且不会超过 Blender 当前采集尺寸。
   4. 移除手动 `Stream Scaling` UI（避免双源配置与误操作）。

### 7.3 关键观测（修复后）

基于本地日志窗口（`transport=shm`）：

1. `invoke_r_resize` 从几十毫秒量级降到约 `0.7ms`（接近可忽略）。
2. `e2e` 稳定在约 `106~121ms`。
3. 当前主要耗时变为：
   1. `b2r`（Blender 采集/读回 + 传入 Rust 可见）：约 `53~65ms`
   2. `load`（前端加载/合成）：约 `43~48ms`
   3. `apply`：约 `48~52ms`

### 7.4 下一阶段优化方向（优先级）

1. **P0：Blender 采集路径降耗（b2r）**
   1. 优先减少 `GPU->CPU` 读回开销（分辨率/采样策略/读取路径）。
   2. 维持 latest-wins，避免大幅改动线程模型导致稳定性回退。
2. **P0：前端合成链路降耗（load/apply）**
   1. 聚焦 `__loadLayerImages` 的 compositing 热点，减少每帧重复工作。
   2. 保持 `skipThumbnail`，继续避免无关链路开销。
3. **P1：观测增强**
   1. 固定输出 `BridgePerfSummary` 的 `avg/p95/max`，作为每次优化回归门槛。
   2. 对首帧握手阶段保留 `waiting stream target hint` 单次日志，便于定位时序问题。
