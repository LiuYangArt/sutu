export type CommandContext =
  | 'global'
  | 'tool'
  | 'panel'
  | 'modal'
  | 'palette'
  | 'artboard'
  // Mutually exclusive canvas-surface contexts: exactly one of them is active
  // alongside `tool`, so commands may share one pointer chord + gesture across
  // the 2D canvas and the skysphere sphere mode without conflicting.
  | 'canvas2d'
  | 'skysphere';

export type PointerGestureType = 'click' | 'clickDrag';

/**
 * Registry default binding entry. Plain strings normalize to a keyboard
 * binding (or a `click` pointer binding for mouse chords); use the object
 * form to give a pointer default an explicit gesture type.
 */
export type DefaultBinding = string | { pointer: string; gesture: PointerGestureType };

export type RepeatPolicy = 'allow' | 'blockOnRepeat';
export type EditablePolicy = 'blockInEditable' | 'allowInEditable' | 'onlyInEditable';
export type CompositionPolicy = 'allow' | 'blockWhenComposing';
export type Visibility = 'user' | 'dev';
export type CommandCategory =
  | 'file'
  | 'edit'
  | 'view'
  | 'tool'
  | 'layer'
  | 'panel'
  | 'settings'
  | 'debug';

export type CommandTrigger = 'shortcut' | 'palette' | 'pointerGesture';
export type ShortcutPlatform = 'windows' | 'mac';

export interface CommandRuntimeState {
  activeContexts: CommandContext[];
  isEditableTarget: boolean;
  isComposing: boolean;
  panelActive: boolean;
  modalActive: boolean;
  paletteActive: boolean;
  target: EventTarget | null;
  event: KeyboardEvent | PointerEvent | null;
}

export interface CommandExecutionContext {
  trigger: CommandTrigger;
  event: KeyboardEvent | PointerEvent | null;
  runtimeState: CommandRuntimeState;
  setPaletteOpen: (open: boolean) => void;
}

export interface CommandDefinition {
  id: string;
  titleKey: string;
  category: CommandCategory;
  contexts: readonly CommandContext[];
  visibility: Visibility;
  defaultBindings: {
    readonly windows: readonly DefaultBinding[];
    readonly mac: readonly DefaultBinding[];
  };
  repeatPolicy?: RepeatPolicy;
  editablePolicy?: EditablePolicy;
  compositionPolicy?: CompositionPolicy;
  when?: (state: CommandRuntimeState) => boolean;
  run: (ctx: CommandExecutionContext) => void | Promise<void>;
}
