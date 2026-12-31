# 测试与验证策略

> 权威配置见 `package.json`、`vitest.workspace.ts`、`tsconfig.json` 与 `.github/workflows/ci.yml`。

## 1. 本地验证分层

| 层级     | 命令                                               | 覆盖内容                                                                                     |
| -------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Focused  | `pnpm test -- <test-file>`                         | 开发循环单测                                                                                 |
| Quick    | `pnpm verify:quick`                                | `typecheck` + 全部边界脚本（Tauri 导入、Floating Edit、UI 规范、快捷键边界、共享 Core 边界） |
| Standard | `pnpm verify:standard`                             | Quick + `lint` + `check:file-size` + 完整 Vitest（`unit-node` + `unit-dom`）                 |
| Strict   | `pnpm verify:strict`                               | Standard + `lint:rust`（`cargo clippy -- -D warnings`）；跑完 Strict 不再重复 Standard       |
| E2E      | `pnpm test:e2e:smoke` / `:functional` / `:nightly` | Playwright 冒烟与功能回归；大画布与真实 GPU 压测使用 `playwright.gpu-stress.config.ts`       |

- 修改 `src-tauri/src/input/` 后至少补跑 `cargo check --manifest-path src-tauri/Cargo.toml --lib`。
- `src/stores/__tests__/abrDesktopWebParity.test.ts` 需要 `dist/` 存在（供 `tauri::generate_context!()` 编译）；无 `dist/` 或设置 `SKIP_DESKTOP_WEB_PARITY=1` 时自动跳过，强制运行可设 `FORCE_DESKTOP_WEB_PARITY=1`。

### Artboard navigation performance

在真实 macOS Tauri WebView 中设置 `localStorage.setItem('sutu.artboardPerf', '1')` 并重启应用，完成固定 Artboard ↔ Canvas 往返后运行：

```bash
pnpm benchmark:artboard-navigation -- --input '/absolute/path/artboard-perf-....ndjson' --session '<fixture-session>'
pnpm benchmark:artboard-report -- --file 'artifacts/artboard-navigation/<fixture-session>/navigation.ndjson' --thresholds scripts/artboard-navigation-thresholds.json --json
```

采样 artifacts 位于 `artifacts/artboard-navigation/<session>/`，不提交大型本机样本。每个 runtime/cache/path 分组至少 20 个样本，才能给出 P95 通过结论。

## 2. 自动化静态护栏

- **TypeScript & ESLint**：`tsconfig.json` 启用 `strict` / `noUnusedLocals` / `noUnusedParameters` / `noUncheckedIndexedAccess`；`.eslintrc.cjs` 强制 `@typescript-eslint/no-explicit-any: error` 及 Canvas 入口白名单（禁止白名单外访问 `pendingPointsRef` / `inputQueueRef`）。
- **Rust Clippy**：`src-tauri/Cargo.toml` 启用 `unwrap_used`、`expect_used`、`print_stdout` warn（`pnpm lint:rust` 以 `-D warnings` 拦截）。
- **仓库边界脚本**：`check:tauri-imports`、`check:floating-edit-boundaries`、`check:ui-conventions`（Toolbar `<select>` 禁令 + 组件 CSS hex/`z-index` 棘轮）、`check:shortcut-boundaries`（`keydown` 旁路白名单 + 禁直读 `.defaultBindings`）、`check:core-boundaries`（`src-tauri/src/core/` 禁引 `tauri::`）、`check:file-size`。
- **i18n 与快捷键单测**：`src/stores/__tests__/i18n.test.ts` 校验 `en-US.json` / `zh-CN.json` key 对齐与命名；`src/commands/registry.test.ts` 校验所有默认绑定可规范化且无冲突。

## 3. CI 边界

- **v2 迁移专项**　[Phase 0 验证清单](./plans/v2-architecture/phase-0.md) 收录入口和证据格式。运行 `pnpm verify:v2` 检查边界、输入与 SDK 示例。`.github/workflows/nightly-tests.yml` 对相关 PR 自动执行，并按路径增跑 Web 冒烟、共享格式和 ABR 一致性。手动触发执行全部专项任务。

- **PR CI（`.github/workflows/ci.yml`）**：在 `ubuntu-latest` 运行 `typecheck`、`lint`、全部边界脚本、Vitest（`SKIP_DESKTOP_WEB_PARITY=1`）及 `pnpm build:dev`。
- **GPU Hardware（`.github/workflows/gpu-hardware-tests.yml`）**：仅在带真实 GPU 的 self-hosted runner 上手动触发。
