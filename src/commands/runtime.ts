import { getCommandDefinitionById } from '@/commands/registry';
import type {
  CommandDefinition,
  CommandExecutionContext,
  CommandRuntimeState,
  EditablePolicy,
  RepeatPolicy,
  CompositionPolicy,
  CommandContext,
  CommandTrigger,
} from '@/commands/types';
import {
  bindingLookupKey,
  keyboardEventToBinding,
  normalizeShortcutBinding,
  pointerEventToBinding,
} from '@/shortcuts/binding';
import { useShortcutStore } from '@/shortcuts/store';
import { isAppExitBlockingInput } from '@/stores/appExit';
import { usePanelStore } from '@/stores/panel';
import { useSettingsStore } from '@/stores/settings';
import { useArtboardStore } from '@/stores/artboard';
import { useDocumentStore } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';

const EVENT_CONSUMED_COMMAND_KEY = Symbol('sutu.shortcutConsumedCommand');
const EVENT_CONSUMED_MARK_KEY = Symbol('sutu.shortcutConsumedMark');

type ShortcutKeyboardEvent = KeyboardEvent & {
  [EVENT_CONSUMED_COMMAND_KEY]?: string;
  [EVENT_CONSUMED_MARK_KEY]?: true;
};

const CONTEXT_PRIORITY: Record<CommandContext, number> = {
  modal: 5,
  palette: 4,
  canvas2d: 3,
  skysphere: 3,
  panel: 3,
  artboard: 2,
  tool: 2,
  global: 1,
};

const TEXT_EDITABLE_INPUT_TYPES = new Set([
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
]);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    const inputType = target.type?.toLowerCase() ?? 'text';
    return TEXT_EDITABLE_INPUT_TYPES.has(inputType);
  }
  return target instanceof HTMLElement && target.isContentEditable;
}

function isPanelActive(target: EventTarget | null): boolean {
  const anyFloatingPanelOpen = Object.values(usePanelStore.getState().panels).some(
    (panel) => panel?.isOpen
  );
  if (anyFloatingPanelOpen) return true;
  if (!(target instanceof Element)) return false;
  return !!target.closest('.curves-panel,.layer-panel,.debug-panel');
}

function isModalActive(): boolean {
  if (useSettingsStore.getState().isOpen) return true;
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '.settings-overlay,.layer-rename-overlay,[role="dialog"][aria-modal="true"]'
    )
  );
}

function resolveActiveContexts(
  paletteActive: boolean,
  modalActive: boolean,
  panelActive: boolean
): CommandContext[] {
  const isArtboardMode = useArtboardStore.getState().appMode === 'artboard-browse';
  // canvas2d and skysphere are mutually exclusive surface contexts layered
  // on top of `tool`, so a pointer chord + gesture may legally have one
  // command per surface mode.
  const isSkysphereSphere =
    useDocumentStore.getState().metadata.documentKind === 'skysphere' &&
    useViewportStore.getState().skysphereViewMode === 'sphere';
  const canvasSurfaceContext: CommandContext = isSkysphereSphere ? 'skysphere' : 'canvas2d';
  if (paletteActive) return ['palette'];
  if (modalActive) return ['modal'];
  if (panelActive) {
    return isArtboardMode
      ? ['panel', 'artboard', 'global']
      : ['panel', canvasSurfaceContext, 'tool', 'global'];
  }
  return isArtboardMode ? ['artboard', 'global'] : [canvasSurfaceContext, 'tool', 'global'];
}

function buildRuntimeState(event: KeyboardEvent | PointerEvent | null): CommandRuntimeState {
  const shortcutState = useShortcutStore.getState();
  const target = event?.target ?? null;
  const paletteActive = shortcutState.paletteOpen;
  const modalActive = isModalActive();
  const panelActive = isPanelActive(target);
  return {
    activeContexts: resolveActiveContexts(paletteActive, modalActive, panelActive),
    isEditableTarget: isEditableTarget(target),
    isComposing:
      typeof KeyboardEvent !== 'undefined' && event instanceof KeyboardEvent
        ? Boolean(event.isComposing)
        : false,
    panelActive,
    modalActive,
    paletteActive,
    target,
    event,
  };
}

function getDefaultRepeatPolicy(definition: CommandDefinition): RepeatPolicy {
  return definition.repeatPolicy ?? 'blockOnRepeat';
}

function getDefaultEditablePolicy(definition: CommandDefinition): EditablePolicy {
  return definition.editablePolicy ?? 'blockInEditable';
}

function getDefaultCompositionPolicy(definition: CommandDefinition): CompositionPolicy {
  return definition.compositionPolicy ?? 'blockWhenComposing';
}

function supportsCurrentContext(
  definition: CommandDefinition,
  runtimeState: CommandRuntimeState
): boolean {
  const active = new Set(runtimeState.activeContexts);
  return definition.contexts.some((context) => active.has(context));
}

function resolveCommandPriority(
  definition: CommandDefinition,
  runtimeState: CommandRuntimeState
): number {
  let maxPriority = -1;
  for (const context of definition.contexts) {
    if (!runtimeState.activeContexts.includes(context)) continue;
    const priority = CONTEXT_PRIORITY[context];
    if (priority > maxPriority) {
      maxPriority = priority;
    }
  }
  return maxPriority;
}

function shouldRunCommand(
  definition: CommandDefinition,
  runtimeState: CommandRuntimeState
): boolean {
  const event = runtimeState.event;
  const repeatPolicy = getDefaultRepeatPolicy(definition);
  if (
    typeof KeyboardEvent !== 'undefined' &&
    event instanceof KeyboardEvent &&
    repeatPolicy === 'blockOnRepeat' &&
    event.repeat
  ) {
    return false;
  }

  const editablePolicy = getDefaultEditablePolicy(definition);
  if (editablePolicy === 'blockInEditable' && runtimeState.isEditableTarget) {
    return false;
  }
  if (editablePolicy === 'onlyInEditable' && !runtimeState.isEditableTarget) {
    return false;
  }

  const compositionPolicy = getDefaultCompositionPolicy(definition);
  if (compositionPolicy === 'blockWhenComposing' && runtimeState.isComposing) {
    return false;
  }

  if (!supportsCurrentContext(definition, runtimeState)) {
    return false;
  }

  if (definition.when && !definition.when(runtimeState)) {
    return false;
  }

  return true;
}

function createExecutionContext(
  trigger: CommandTrigger,
  runtimeState: CommandRuntimeState
): CommandExecutionContext {
  return {
    trigger,
    event: runtimeState.event,
    runtimeState,
    setPaletteOpen: (open: boolean) => {
      useShortcutStore.getState().setPaletteOpen(open);
    },
  };
}

function runCommand(
  definition: CommandDefinition,
  trigger: CommandTrigger,
  runtimeState: CommandRuntimeState
): void {
  const result = definition.run(createExecutionContext(trigger, runtimeState));
  if (result && typeof (result as Promise<void>).then === 'function') {
    void (result as Promise<void>).catch((error) => {
      console.warn(`[shortcuts] Command run failed: ${definition.id}`, error);
    });
  }
}

function pickBestCommand(
  commandIds: string[],
  runtimeState: CommandRuntimeState
): CommandDefinition | null {
  let selected: CommandDefinition | null = null;
  let selectedPriority = -1;

  for (const commandId of commandIds) {
    const definition = getCommandDefinitionById(commandId);
    if (!definition) continue;
    if (!shouldRunCommand(definition, runtimeState)) continue;
    const priority = resolveCommandPriority(definition, runtimeState);
    if (priority < 0) continue;
    if (!selected || priority > selectedPriority) {
      selected = definition;
      selectedPriority = priority;
    }
  }

  return selected;
}

function markConsumed(event: KeyboardEvent, commandId: string): void {
  const e = event as ShortcutKeyboardEvent;
  e[EVENT_CONSUMED_MARK_KEY] = true;
  e[EVENT_CONSUMED_COMMAND_KEY] = commandId;
}

export function getConsumedCommandId(event: KeyboardEvent): string | null {
  const e = event as ShortcutKeyboardEvent;
  return e[EVENT_CONSUMED_COMMAND_KEY] ?? null;
}

export function isShortcutEventConsumed(event: KeyboardEvent): boolean {
  const e = event as ShortcutKeyboardEvent;
  return e[EVENT_CONSUMED_MARK_KEY] === true;
}

export function dispatchShortcutKeyboardEvent(event: KeyboardEvent): boolean {
  if (isAppExitBlockingInput()) return false;
  if (isShortcutEventConsumed(event)) return true;

  const shortcutState = useShortcutStore.getState();
  if (shortcutState.recording) return false;

  const binding = keyboardEventToBinding(event);
  if (!binding) return false;

  const commandIds = shortcutState.commandIdsByBinding[`keyboard:${binding}`] ?? [];
  if (commandIds.length === 0) return false;

  const runtimeState = buildRuntimeState(event);
  const selectedCommand = pickBestCommand(commandIds, runtimeState);
  if (!selectedCommand) return false;

  markConsumed(event, selectedCommand.id);
  event.preventDefault();
  event.stopPropagation();

  runCommand(selectedCommand, 'shortcut', runtimeState);
  return true;
}

export function executeCommandById(
  commandId: string,
  trigger: CommandTrigger = 'palette',
  event: KeyboardEvent | PointerEvent | null = null
): boolean {
  if (isAppExitBlockingInput()) return false;
  const definition = getCommandDefinitionById(commandId);
  if (!definition) return false;
  const runtimeState = buildRuntimeState(event);
  if (definition.when && !definition.when(runtimeState)) return false;
  runCommand(definition, trigger, runtimeState);
  return true;
}

/**
 * Opaque pointerdown resolution for one gesture type. The runtime state is
 * captured at pointerdown, so context/when gates never re-run mid-sequence
 * and command ownership cannot drift.
 */
export interface ResolvedPointerShortcut {
  commandId: string;
  runtimeState: CommandRuntimeState;
}

export interface PointerShortcutGestureResolution {
  click: ResolvedPointerShortcut | null;
  clickDrag: ResolvedPointerShortcut | null;
}

function resolveGestureCandidate(
  chord: string,
  gesture: 'click' | 'clickDrag',
  runtimeState: CommandRuntimeState
): ResolvedPointerShortcut | null {
  const binding = normalizeShortcutBinding(chord, gesture);
  if (!binding) return null;
  const commandIds =
    useShortcutStore.getState().commandIdsByBinding[bindingLookupKey(binding)] ?? [];
  if (commandIds.length === 0) return null;
  const selectedCommand = pickBestCommand(commandIds, runtimeState);
  if (!selectedCommand) return null;
  return { commandId: selectedCommand.id, runtimeState };
}

/**
 * Resolve-only pointer shortcut dispatch for the Click / Click Drag model.
 *
 * Resolves BOTH gesture candidates for this pointerdown through the exact
 * same binding lookup, context priority, and gates as keyboard dispatch — in
 * a single pass. It never calls `run`, never touches
 * preventDefault/stopPropagation, and never marks the event consumed — DOM
 * side effects, capture, and the gesture session belong to the caller, which
 * must resolve each pointerdown at most once and must not re-resolve on
 * pointermove/pointerup.
 *
 * Returns null when neither a Click nor a Click Drag candidate exists; the
 * caller must then let the pointer fall through untouched.
 */
export function resolvePointerShortcutGestures(
  event: PointerEvent
): PointerShortcutGestureResolution | null {
  if (isAppExitBlockingInput()) return null;
  if (event.type !== 'pointerdown') return null;
  if (event.isPrimary === false) return null;

  const shortcutState = useShortcutStore.getState();
  if (shortcutState.recording) return null;

  const chord = pointerEventToBinding(event);
  if (!chord) return null;

  const runtimeState = buildRuntimeState(event);
  const resolution: PointerShortcutGestureResolution = {
    click: resolveGestureCandidate(chord, 'click', runtimeState),
    clickDrag: resolveGestureCandidate(chord, 'clickDrag', runtimeState),
  };
  if (!resolution.click && !resolution.clickDrag) return null;
  return resolution;
}

/**
 * Executes a command that was already resolved (and gated) at pointerdown.
 * Used for Click execution on pointerup and for one-shot Click Drag commands
 * at threshold crossing; no re-gating happens here.
 */
export function executeResolvedPointerShortcut(
  resolution: ResolvedPointerShortcut,
  event: PointerEvent
): boolean {
  if (isAppExitBlockingInput()) return false;
  const definition = getCommandDefinitionById(resolution.commandId);
  if (!definition) return false;
  runCommand(definition, 'pointerGesture', { ...resolution.runtimeState, event });
  return true;
}

export function attachShortcutRuntime(): () => void {
  const handleKeyDown = (event: KeyboardEvent): void => {
    dispatchShortcutKeyboardEvent(event);
  };

  window.addEventListener('keydown', handleKeyDown, { capture: true });
  return () => {
    window.removeEventListener('keydown', handleKeyDown, { capture: true });
  };
}
