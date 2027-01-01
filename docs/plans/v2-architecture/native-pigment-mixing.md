# 原生笔刷颜料混合：研究与架构预留

2027-01-01，用户希望后续增加类似 Mixbox 的自然颜料混色。独立待办 [#256](https://github.com/LiuYangArt/sutu/issues/256)，不阻塞重构。本页不是已实施的颜料模拟，也不承诺一定引入第三方代码。前一版 CPU-only 方案记录于 [#95](https://github.com/LiuYangArt/sutu/issues/95)；当前新分支未采用其代码。

## 首批研究候选

- [Mixbox 官方仓库](https://github.com/scrtwpns/mixbox)：颜色行为参照。CC BY-NC 4.0，商业使用需另外授权；不将其代码、shader 或 LUT 复制到 Sutu。
- [Spectral.js 3.0.0](https://github.com/rvanwijnen/spectral.js/blob/3.0.0/LICENSE)：MIT，完整光谱 K-M 方案，后续做固定版本 CPU 数值参考，考虑 Rust/WGSL 移植；实际引用保留许可与作者声明。
- [Capy Canvas 渲染设计](https://github.com/capyatelier/capycanvas/blob/main/docs/internals/rendering.md)：已有 Rust + WGSL 五波段 K-M 近似，光谱数据取自 Spectral.js 3.0.0；参照 [许可和 attribution](https://github.com/capyatelier/capycanvas/blob/main/THIRD_PARTY_NOTICES.md)。与完整光谱对照后再选择，未在 Sutu 实测速度/画质，不复制整个项目。
- [libmypaint brushmodes.c](https://github.com/mypaint/libmypaint/blob/master/brushmodes.c)：ISC 库的十波段 WGM 混色与低透明度处理经验（非相同 K-M 数学）；用来评估低 alpha/湿拖引起的边缘问题，不搬 CPU 引擎。

## 保留的接口与非目标

沿用 v2.3 §4.2 的 Class A/B/C 执行等级，不为未实现的颜料模式新增复杂插件 API。真正扩展笔刷配置与 replay schema 时，必须保留以下区分：

1. **色彩字段非混色模型。** 颜色的工作色彩空间、直色与预乘 alpha 表示、gamut policy 分开，色盘 HSV/OKLCH 选择（#255）不改变笔刷算子。默认 RGB 路径保持与既有行为一致。
2. **混色非图层混合。** 笔刷 ColorMixModel 算法 ID/版本在 Down 冻结并写入回放记录；颜色对在统一工作空间中混合，浓度权重/tint strength 与覆盖率/流量/alpha 合成不同。层 Normal/Multiply 等仍是原合成模块，不因选择颜料混合改变整个文档图层语义。纯色对色函数可同时服务调色台、梯度；首期可只编译已验证 RGB kernel，不预先创建空泛实现。
3. **反馈状态可独立。** 涂抹与湿混的 Class C 读取有效已提交/局部在途状态，携色、浓度、顺序时间步和邻域 halo 作为 GPU worker 的明确依赖，不能由面板读像素或改写根。WGSL pipeline 只在选择相应笔刷时激活，无 per-pixel 跨进程插件调用。
4. **默认 RGBA16F 不加波段。** 首期 RGB-in/RGB-out 近似可在寄存器/局部 scratch 做光谱运算，权威 Mip0 继续保存现有 RGBA，且预乘/透明像素规范保持。真正可重混的多颜料持久态或湿媒介暂存需独立版本化格式和显存预算，再经用户验收后实施。不能因设想中的未来功能让每张普通画布膨胀。
5. **恢复与确定性。** 非线性混色可能依赖顺序及精度，replay 保存算法版本、工作空间、输入、混合参数/必要状态；通过同一 transaction/候选页表落盘。保存、撤销、重做和恢复无静默退化；透明确保无杂边，GPU 热路径不读回画布像素。

## 后续验证

先纯色块/渐变和笔刷样例，固定多个有实际意义的颜料对（黄蓝、红蓝、白/深色、透明边界）；对比完整光谱与 5/10 波段近似的视觉、色差、端点、低 alpha、颜色失真和 GPU 耗时，跨 tile 顺序/分批对照及 CPU/GPU 一致性。大笔刷按已制定的 4K/8K 负载、真实 pen/Present 和队列/显存门禁验收，GPU 只做选配，普通 RGB 无功能和性能退化。待 #256 评估通过才实现；当前不添加依赖、不改变图层色彩模型。
