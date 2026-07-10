export type CommandContext = 'global' | 'tool' | 'panel' | 'modal' | 'palette' | 'artboard';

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
  contexts: CommandContext[];
  visibility: Visibility;
  defaultBindings: {
    windows: string[];
    mac: string[];
  };
  repeatPolicy?: RepeatPolicy;
  editablePolicy?: EditablePolicy;
  compositionPolicy?: CompositionPolicy;
  when?: (state: CommandRuntimeState) => boolean;
  run: (ctx: CommandExecutionContext) => void | Promise<void>;
}
