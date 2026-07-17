/**
 * Action bridge between the command registry and the mounted Artboard
 * workspace.
 *
 * Commands such as `artboard.editSelected` must reuse the workspace's
 * transient-flush ordering (`flushTransientRuntime()` before
 * `enterSelectedCanvas()`), which only lives in the workspace component.
 * The workspace registers its handlers here on mount and unregisters on
 * unmount so no StrictMode/HMR residue survives. Registry `run`
 * implementations must throw when a required action is missing instead of
 * silently falling back to the store.
 */
export interface ArtboardWorkspaceActions {
  enterSelectedCanvas: () => void | Promise<void>;
}

const registeredActions: Partial<ArtboardWorkspaceActions> = {};

export function registerArtboardWorkspaceActions(actions: ArtboardWorkspaceActions): () => void {
  registeredActions.enterSelectedCanvas = actions.enterSelectedCanvas;
  return () => {
    if (registeredActions.enterSelectedCanvas === actions.enterSelectedCanvas) {
      delete registeredActions.enterSelectedCanvas;
    }
  };
}

export function getArtboardWorkspaceAction<K extends keyof ArtboardWorkspaceActions>(
  action: K
): ArtboardWorkspaceActions[K] | undefined {
  return registeredActions[action];
}
