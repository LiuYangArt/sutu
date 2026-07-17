/**
 * @description 功能测试: [Feature]: M6.6 快捷键系统（Settings > Shortcut Keys，独立快捷键配置文件）
 * @issue #112
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { keyboardEventToBinding } from '@/shortcuts/binding';
import { useShortcutStore } from '@/shortcuts/store';

describe('[Feature]: M6.6 快捷键系统（Settings > Shortcut Keys，独立快捷键配置文件）', () => {
  beforeEach(() => {
    localStorage.clear();
    const store = useShortcutStore.getState();
    store.resetAllBindings();
    store.setPaletteOpen(false);
    store.setRecording(false);
    useShortcutStore.setState({ initialized: true });
  });

  it('能够识别键盘组合并生成统一绑定字符串', () => {
    const binding = keyboardEventToBinding(
      new KeyboardEvent('keydown', {
        code: 'KeyS',
        ctrlKey: true,
        shiftKey: true,
      })
    );
    expect(binding).toBe('Ctrl+Shift+S');
  });

  it('同上下文冲突时阻止保存', () => {
    const result = useShortcutStore
      .getState()
      .setCommandBindings('file.save', [{ kind: 'keyboard', chord: 'Ctrl+O' }]);
    expect(result.ok).toBe(false);
    expect(result.conflicts?.some((conflict) => conflict.otherCommandId === 'file.open')).toBe(
      true
    );
  });

  it('允许将命令快捷键清空为未绑定', () => {
    const result = useShortcutStore.getState().setCommandBindings('file.save', []);
    expect(result.ok).toBe(true);
    expect(useShortcutStore.getState().bindings['file.save']).toEqual([]);
  });

  it('支持导出后导入并恢复绑定', () => {
    const store = useShortcutStore.getState();
    const updateResult = store.setCommandBindings('file.save', [
      { kind: 'keyboard', chord: 'Ctrl+Alt+S' },
    ]);
    expect(updateResult.ok).toBe(true);

    const exported = store.exportBindingsToJson();
    store.resetAllBindings();
    expect(useShortcutStore.getState().bindings['file.save']).toEqual([
      { kind: 'keyboard', chord: 'Ctrl+S' },
    ]);

    const importResult = useShortcutStore.getState().importBindingsFromJson(exported);
    expect(importResult.ok).toBe(true);
    expect(useShortcutStore.getState().bindings['file.save']).toEqual([
      { kind: 'keyboard', chord: 'Ctrl+Alt+S' },
    ]);
  });

  it('导出和兼容导入后都保持 unified routingMode 字段', () => {
    const store = useShortcutStore.getState();

    const exported = JSON.parse(store.exportBindingsToJson()) as {
      routingMode?: string;
    };
    expect(exported.routingMode).toBe('unified');

    const importResult = store.importBindingsFromJson(
      JSON.stringify({
        version: 1,
        updatedAt: '2026-02-23T00:00:00.000Z',
        routingMode: 'legacy',
        bindings: {
          'file.save': ['Ctrl+Alt+S'],
        },
      })
    );
    expect(importResult.ok).toBe(true);
    expect(useShortcutStore.getState().bindings['file.save']).toEqual([
      { kind: 'keyboard', chord: 'Ctrl+Alt+S' },
    ]);

    const reExported = JSON.parse(store.exportBindingsToJson()) as {
      routingMode?: string;
    };
    expect(reExported.routingMode).toBe('unified');
  });
});
