# 原生压感链路历史补偿审计（2027-01-01）

本次按用户反馈审查旧版与原生分支。目标不是追求与所有历史补丁逐像素一致，而是保留经验证的正常画笔体验，明确地区分原始采样、传感器响应、笔划采样、形状/透明度与渲染精度。这里的建议不等同于已改动旧版或者通过实体 Wacom 验证。

## 发现与迁移决策

| 优先级 | 旧/原生行为及证据 | 风险与建议 |
|---|---|---|
| P0 已关闭 | #214：`src/components/Canvas/brushRenderer/processPoint.ts`、`helpers.ts`、`src/engine/kritaParityInput/pipeline/kritaPressurePipeline.ts`：0–8% starter/continuation、WinTab fallback 8–20%、强制每输入生成 dab 的可选开关、可见性 3% floor。原生 `DabRecoveryMode::NoCompensation` 已在 8a94d00f 启用。 | 不默认继承。保留正常 spacing/短点/终点；旧历史模式仅供测试 A/B，实体板确认后再删除。 |
| P0 不迁移 | `src/components/Canvas/inputSession/nativeTailGrace.ts` + `nativeTailController.ts`：DOM Pointer Up 或 proximity leave 后，低压不超过12%、最近移动条件等可延迟终止32ms。 | 为旧 DOM/native 双流抢占问题；不是压力曲线算法。Native WinTab/Pointer 独占 source，当前未移植这个计时器。除非同一真实源的证据说明有必要，不引入等待；正确消费原始 Up 前已有队列，不丢尾、不接旧代次。 |
| P1 新架构仍有 | `crates/sutu-native-engine/src/brush/recipe.rs` 继承 `src/utils/shapeDynamics.ts` 的 0.05px 最小动态 size；亚像素笔尖放大到 1px 并按面积 size² 折算。 | 亚像素覆盖是真实渲染需要，保留；逻辑 size 的非零下限应单独评估。例如 pressure-size=true、pressure-opacity=false、linear pressure=0 时，0.05px 仍可能产生 alpha ceiling 0.0025，超过现有截断。不要把零压下限隐式写进所有笔刷；显式用户最小直径和关闭压感开关的语义另行保存。 |
| P1 新架构仍有 | `brush/bins.rs` 扔掉 ceiling≤0.001；`brush/coverage.rs` / `sutu-native-gpu/src/round.wgsl` 忽略 mask<0.001、headroom≤0.001；透明橡皮擦旧 `tileComposite.wgsl` 的最终 alpha≤0.0001 也对应 guard。 | 这是数值/性能截断，不是补点。旧阈值未必适合 RGBA16F，可能截掉很淡的笔尖/边缘；1% 不是唯一最低值，实际 coverage/flow/subpixel 会相乘。先用无补偿同轨迹扫 0–2%、极小笔尖及高密度，分别记录累积 alpha/能量与 GPU 时间，再选择精度下限，不能把“可见”强行抬高。 |
| P1 输入协议风险，需实体证据 | `crates/sutu-input/src/wintab_adapter.rs`：contact bit OR pressure>0 决定接触，Up 强制 normalized pressure=0；原始 pressure 仍记录。MacNative 当前同样强制 Up=0，但没有原始 pressure 字段。Pointer adapter 真实 Up 若有压力保留，没有则0。WinTab native 已拒绝非零起点/无有效最大值的未知轴，不猜量程。 | 保留接触状态与真实压力为独立信号。真实设备检查按钮释放但还有残余压力、压力暂时为0但仍接触、proximity leave、最后有效点和快速连续两笔。区分正常数学收笔与硬件报告；不要为修 session 把有效压感硬设0，也不要误把 hover 当笔触。不能仅凭代码认定所有驱动行为一致。 |
| P2 旧版专用工具 | `src/components/Canvas/fanBrush/useFanBrushStrokeRuntime.ts` 把输入 pressure clamp 至 [0.01,1]，零压变为1%。 | 不预设为扇形笔刷的必要特性。迁移时优先真实输入；若需要最小可见扇面，做独立有明确语义的笔刷参数。当前原生 Round/StaticTip 不使用此代码。 |
| P2 显式平滑算法 | `src/engine/kritaParityInput/toolSmoothing/leashSpline.ts` 在 stabilization>0 时 One Euro 对压力低通，leash 会继续按位置推进混合 pressure、样条可能产生超界后 clamp。原生 Basic 参数 stabilization=0（`leash_smoothing.rs`），已经绕过 One Euro 滤波，但 leash 插值仍然存在，默认 Basic 不开启。 | 不是输入 bug 补丁，而是用户选择平滑后的正常算法，但几何平滑≠压力滤波。验证恒定压力、急促压感峰/谷、收笔，跟用户明确选择匹配。不让默认未平滑路径增加压力延迟；选项未来可独立几何/压力平滑，勿未经批准改变现有算法。 |
| P3 自定义曲线存档 | `src/utils/pressureCurve.ts`、`src/stores/settings/normalizers.ts` 对 >32 点曲线压缩至约24点候选，允许最大绝对误差0.015/平均0.004。默认少量点不压缩；原生 `PressureLut::from_samples` 按 Float32 固定现有采样，不再拟合。 | 压感曲线低端误差可能相对大。迁移新编辑器时保存原始控制点与已生效 LUT，默认不做有损压缩；旧输出只读兼容，不悄悄重建曲线。 |

## 明确保留的基础机制

- 原始量程到 [0,1] 正规化、非法/丢失 active pen 压力显式报错、单一来源/代次 fence、历史去重与严格顺序、单调时间校正及其独立诊断计数。鼠标没有压感，可明确标记合成1；绝不把该值当成真实 pen pressure。
- 真实的全局压力 LUT 与用户明确启用的 size/flow/opacity 响应、笔刷间距插值、短 tap/terminal、亚像素抗锯齿；普通 pressure-off 笔刷维持用户选定的固定属性。不是为了“压感不够”在数据层造点。
- 单笔 immutable recipe 与持有期间的前缀/最终同语义，无 GPU→CPU 实时读回。Native Wacom/实体 Present 未测，不将合成轨迹当真板。

## 验证顺序

1. 非真实输入：zero/近零/1–2%/5–20%/1.0 压力扫、每项 pressure toggle、same-position short tap、慢扫/快扫、笔尖小于1px、边缘/soft mask、线性与实际 LUT、Build-up 开关；隔离空间间距、压力映射和 raster 能量。CPU/GPU F16 逐像素 + 输出 alpha 曲线 + opt-in 策略 A/B、GPU 工作量。
2. 实体板：WinTab/Pointer 分开且只开一个 Sutu，录制原始包与采样时间、对照 Down/Move/Up、raw 与 mapped pressure、接触状态；尤其轻触起笔、慢速轻线、快速收笔、极低压反复落笔、不接触 hover。优先消除 raw 输入问题，而不是增加笔刷补偿。
3. 确认真实路径后决定移除历史对照策略；未证实的上述项不直接更改旧 master 或牺牲现有体验。文档仅为重构审核，不提前扩大插件/工具范围。

### 另外发现：正常起笔与短点的采样策略也值得拆开确认

原生 `RoundStrokePlanner::push` 直接沿用旧 `KritaPressurePipeline` 的起笔语义：首个 Down 通常只初始化前一采样，等移动跨过 spacing 才发 dab；之前 <=8% 的特判反而提前发首 dab。原生 NoCompensation 删除该特判后，各压力走相同正常 spacing，但静止 Down 在抬笔前可能不出可见笔点。已测试的 held-prefix 与终点行为证明这一点，不把它当丢包。若实体板发现慢起笔/点按反馈不理想，应考虑统一的真实 Down 首 dab + 正常 spacing carry，而不是恢复仅低压补点。

短 tap 现有终点逻辑：如果整段没有正压 dab，则补一次上一真实正压点，并追加不同 Up 样本。默认 pressure-opacity 开启时零压 Up 不生成可见能量；若 pressure-size/opacity/flow 都关闭，零压 Up 可能满足固定笔尖参数，低 flow 下两个同位置 dab 会比一次更深。应以单 dab 与快速点按 oracle 对照（同位置 Up、独立 pressure toggle、0–1 flow、build-up）再决定终点去重/接触结束策略，不随意删除保障短点的正常逻辑。测试时把“真实 Down 的画笔反馈”与“为丢样制造额外点”明确分开。

### 压力源量化与接触状态的独立验收（2027-01-01 22:15）

- Windows Pointer 的 POINTER_PEN_INFO.pressure 是 0–1024 的整数，PEN_MASK_PRESSURE 是独立有效位。真实0、字段缺失、没有接触是三种不同事件。原生适配器已拒绝 active pen 无 pressure、保留真实0。依据 [Microsoft POINTER_PEN_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-pointer_pen_info)、[PEN_MASK 常量](https://learn.microsoft.com/en-us/windows/win32/inputmsg/pen-mask-constants)。
- WinTab 的 DVC_NPRESSURE 为设备实际报告的轴范围及分辨率，[Wacom WinTab reference](https://developer-docs.wacom.com/docs/icbt/windows/wintab/wintab-reference/)；历史 #213/#214 记录 PTH-660 与8192级，不等于当前连接设备/轴实测。不要让 Pointer 与 WinTab 对同一个假想原始量化级数负责。
- 在既定轻触、轻压线、收笔与连续两笔验收内，只打开一个 Sutu，分别记录来源、设备型号/实际轴、raw pressure+有效位、contact/phase/seq、归一化值、LUT 后压力、规划 dab 与 alpha。合成序列覆盖0、首几个可区分的原始计数、缺字段、仍接触的正→0、Up 后新笔。原始层已经出现阶梯时不要靠画笔补点；只有接受完整 raw 后的非预期丢失才定位下游。正常 spacing/cutoff 与输入丢样分开计量。不要求额外真人测试，也不以合成数据声称真实 Wacom 通过。

合成对照已验证：Pointer raw1/1024 在 NoCompensation + 真实 linear LUT 的 planner 保留，未产生额外 dab，之后被现有 0.001 raster ceiling/headroom 截断；raw2/1024 可写 alpha。WinTab 合成 8191 轴首3个计数/真实0/Up后新笔均准确；当前实体设备和轴仍未测。见原生 adapter 小型测试。
