## Summary

## Validation

- [ ] `pnpm verify:standard`（PR ready）或 `pnpm verify:strict`（合并前）
- [ ] 未在最高层验证后重复运行其子检查
- [ ] `cargo check --manifest-path src-tauri/Cargo.toml --lib`

## Runtime-First Checklist

- [ ] No new business-layer direct import of `@tauri-apps/*` (only `src/platform/adapter/tauri/**` allowed)
- [ ] Web fallback exists for newly-added runtime capabilities (supported or explicit unsupported)
- [ ] User-visible runtime error messages are understandable and use i18n keys when applicable

## Input Ingress Guard (Required for input-related PRs)

- [ ] All input sources (`wintab/macnative/pointerevent`) flow through `UnifiedSessionRouterV3 + IngressGateStateV3`
- [ ] No bypass writes to drawing main queue outside whitelist modules
- [ ] `native_pump` remains debug fallback only (not default primary consume path)
- [ ] `bufferEpoch + seq rewind` recovery behavior remains covered

## Required Regression Tests (input-related PRs)

- [ ] `pnpm test -- src/components/Canvas/__tests__/usePointerHandlers.nativeOffset.test.ts`
- [ ] `pnpm test -- src/components/Canvas/__tests__/useUnifiedInputIngress.test.ts`
- [ ] `pnpm test -- src/engine/kritaParityInput/__tests__/unifiedSessionRouterV3.test.ts`
- [ ] `pnpm test -- src/engine/kritaParityInput/__tests__/macnativePipelineV3.test.ts`
- [ ] `pnpm test -- src/engine/kritaParityInput/__tests__/macnativeSeqRewindRecovery.test.ts`

## Blocking Metrics (if trace attached)

- [ ] `native_pump_primary_consume_rate = 0`
- [ ] `space_pan_draw_leak_count = 0`
- [ ] `host_to_ingress_consume_p95_ms <= 12`
