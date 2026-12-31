# Artboard 返回链路：预览清晰度回归与后台保存“等待舞台”误设计（2026-04-19)

## 1. Summary

这次处理的是同一条 `canvas -> artboard` 返回链路里的两个连续问题：

1. 为了优化桌面端 dirty-tile return commit，把 snapshot 收瘦后，artboard 中的 canvas preview 退化成了低分辨率缩略图。
2. 即使已经切回了 artboard，界面仍然把后台 return commit 渲染成一个明显的 `Saving` 阶段，导致用户主观感受仍像“退出还在等保存”。

最终结论是：

1. 保存优化可以做，但不能牺牲 artboard 主显示 preview 的清晰度。
2. 后台保存可以继续跑，但不该再用阻塞式/舞台式 UI 语言去表达。

## 2. User Impact

用户可见问题有两个：

1. 返回 artboard 后，canvas 卡片会糊成明显低清图，体验远差于 web。
2. 返回 artboard 后，还会出现一个显式的 `Saving` 等待阶段，破坏“已经退出编辑”的即时感。

这两个问题叠加后，用户实际感知到的是：

1. 为了速度牺牲了画质。
2. 为了后台保存又牺牲了退出手感。

这两点都违背了本轮优化的原始目标。

## 3. Root Cause

### 3.1 Slim snapshot contract was over-trimmed

真正的回归点不在持久化层，而在前端 return snapshot contract：

1. `resolvePreviewDataUrl()` 本来就优先读 `flattenedPngBytes`，只有拿不到时才退回 `thumbnailPngBytes`。
2. 这次为了让 `.sutu` dirty-tile return 更轻，错误地把 slim path 做成了“只留 thumbnail，不留 flattened”。
3. 结果就是 artboard preview 必然回退到 thumbnail。

也就是说，问题不是“哪里偷偷把图降采样了”，而是 return snapshot 自己把高清 preview 候选删掉了。

### 3.2 Background save reused blocking-stage visual language

`returnToBoardAction()` 其实已经是：

1. 先切回 `artboard-browse`。
2. 再在后台跑 `startBackgroundReturnCommit()`。

真正让用户仍然觉得“还在等”的，不是 mode switch 没发生，而是 UI 继续把后台 return commit 表达成了一个强感知阶段：

1. 当前 item 被打上 `is-saving`。
2. 卡片上覆盖一个很重的 `Saving` 遮罩。
3. 用户虽然已经回到了 artboard，但视觉上仍像卡在保存流程里。

这属于状态表达错误，而不是状态机本身错误。

## 4. Fixes

### 4.1 Keep preview-preserving shell instead of thumbnail-only shell

最终的 slim return contract 改成：

1. 保留 `flattenedPngBytes`。
2. 保留 `thumbnailPngBytes`。
3. 裁掉 `layerPngBytes`。

这样可以同时满足：

1. artboard 仍然展示高清 preview。
2. dirty-tile durable save 仍然不回到逐层 PNG 的重路径。

### 4.2 Align benchmark shell with the real frontend contract

workspace benchmark 之前的文案和 shell contract 都偏向 `thumbnail-only` 描述，已经不再准确。

这次一起改成了真实落地语义：

1. shell 保留 flattened preview。
2. shell 仍不带 layer PNG bytes。
3. benchmark 描述明确写成 preview-preserving dirty-tile return-style commit。

### 4.3 Remove the explicit Saving stage from artboard cards

后台 return commit 继续保留，但 artboard 不再把它渲染成一个需要用户等待的舞台效果：

1. 删除 `ArtboardItemCard` 上的 `is-saving` 样式。
2. 删除大号 `Saving` 遮罩。
3. 保留后台持久化状态，但不再把它伪装成退出流程的一部分。

## 5. Verification

本轮验证覆盖：

```bash
pnpm benchmark:workspace
pnpm test
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

验证结果：

1. `pnpm benchmark:workspace` 跑通，dirty-tile return-style contract 仍维持轻量 shell。
2. `pnpm test` 全量通过。
3. `code-change-verification` 返回 `success`，仅有既有长文件告警。

## 6. Lessons Learned

1. `thumbnail` 是索引用缩略图，不是 artboard 主显示 preview；两者不能混为一个 contract。
2. 做“收瘦 snapshot”时，必须先区分哪些字段是可删的持久化负担，哪些字段其实承担着 UI fidelity。
3. benchmark 不能只测“后端还能不能写得快”，还要和前端真实 UX contract 对齐，否则很容易在“数据上更轻”时引入用户体验回归。
4. 后台保存如果不阻塞交互，就不该再使用强阻塞语义的 UI 提示；否则用户体感上仍会把它理解为等待阶段。
5. 对 `canvas -> artboard` 这类返回链路，性能优化和 visual fidelity 必须一起验收，不能只看其中一边。

## 7. Guardrails

1. 以后任何 artboard return snapshot slimming，都要先明确：`flattenedPngBytes` 是否仍承担主 preview 责任。
2. 若 UI 已经切回 browse 态，默认不要再叠加强感知的“Saving”舞台效果，除非它真的阻塞用户继续操作。
3. benchmark contract 变化时，要同步核对前端真实 return path，避免“测试测的是 A，用户看到的是 B”。
