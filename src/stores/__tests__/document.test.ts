import { describe, it, expect, beforeEach } from 'vitest';
import { useDocumentStore } from '../document';

describe('DocumentStore', () => {
  beforeEach(() => {
    // Reset store before each test
    useDocumentStore.getState().reset();
  });

  describe('initDocument', () => {
    it('should initialize document with given dimensions', () => {
      const store = useDocumentStore.getState();

      store.initDocument({ width: 1920, height: 1080, dpi: 300 });

      const state = useDocumentStore.getState();
      expect(state.width).toBe(1920);
      expect(state.height).toBe(1080);
      expect(state.dpi).toBe(300);
    });

    it('should create a default background layer', () => {
      const store = useDocumentStore.getState();

      store.initDocument({ width: 800, height: 600, dpi: 72 });

      const state = useDocumentStore.getState();
      expect(state.layers).toHaveLength(1);

      const firstLayer = state.layers[0];
      expect(firstLayer).toBeDefined();
      expect(firstLayer!.name).toBe('Background');
      expect(firstLayer!.type).toBe('raster');
      expect(state.activeLayerId).toBe(firstLayer!.id);
      expect(state.selectedLayerIds).toEqual([firstLayer!.id]);
      expect(state.layerSelectionAnchorId).toBe(firstLayer!.id);
    });

    it('should support transparent background (no Background layer)', () => {
      const store = useDocumentStore.getState();

      store.initDocument({
        width: 800,
        height: 600,
        dpi: 72,
        background: { preset: 'transparent' },
      });

      const state = useDocumentStore.getState();
      expect(state.layers).toHaveLength(1);
      expect(state.layers[0]!.name).toBe('Layer 1');
      expect(state.layers[0]!.isBackground).not.toBe(true);
    });

    it('should set backgroundFillColor when creating a background layer', () => {
      const store = useDocumentStore.getState();

      store.initDocument({
        width: 800,
        height: 600,
        dpi: 72,
        background: { preset: 'black', fillColor: '#000000' },
      });

      const state = useDocumentStore.getState();
      expect(state.backgroundFillColor).toBe('#000000');
      expect(state.layers).toHaveLength(1);
      expect(state.layers[0]!.name).toBe('Background');
      expect(state.layers[0]!.isBackground).toBe(true);
    });
  });

  describe('addLayer', () => {
    beforeEach(() => {
      useDocumentStore.getState().initDocument({ width: 800, height: 600, dpi: 72 });
    });

    it('should add a new layer', () => {
      const store = useDocumentStore.getState();

      store.addLayer({ name: 'Layer 1', type: 'raster' });

      const state = useDocumentStore.getState();
      expect(state.layers).toHaveLength(2);

      const secondLayer = state.layers[1];
      expect(secondLayer).toBeDefined();
      expect(secondLayer!.name).toBe('Layer 1');
    });

    it('should set new layer as active', () => {
      const store = useDocumentStore.getState();

      store.addLayer({ name: 'Layer 1', type: 'raster' });

      const state = useDocumentStore.getState();
      const secondLayer = state.layers[1];
      expect(secondLayer).toBeDefined();
      expect(state.activeLayerId).toBe(secondLayer!.id);
    });

    it('should create layer with default properties', () => {
      const store = useDocumentStore.getState();

      store.addLayer({ name: 'Test', type: 'raster' });

      const layer = useDocumentStore.getState().layers[1];
      expect(layer).toBeDefined();
      expect(layer!.visible).toBe(true);
      expect(layer!.locked).toBe(false);
      expect(layer!.opacity).toBe(100);
      expect(layer!.blendMode).toBe('normal');
    });

    it('should insert new layer above the active layer by default', () => {
      const store = useDocumentStore.getState();

      store.addLayer({ name: 'Layer 1', type: 'raster' });
      store.addLayer({ name: 'Layer 2', type: 'raster' });

      const backgroundId = useDocumentStore.getState().layers[0]!.id;
      store.setActiveLayer(backgroundId);
      store.addLayer({ name: 'Inserted', type: 'raster' });

      const state = useDocumentStore.getState();
      expect(state.layers.map((layer) => layer.name)).toEqual([
        'Background',
        'Inserted',
        'Layer 1',
        'Layer 2',
      ]);
      expect(state.activeLayerId).toBe(state.layers[1]!.id);
    });

    it('should allow explicitly inserting a new layer at the top', () => {
      const store = useDocumentStore.getState();

      store.addLayer({ name: 'Layer 1', type: 'raster' });
      const backgroundId = useDocumentStore.getState().layers[0]!.id;
      store.setActiveLayer(backgroundId);
      store.addLayer({ name: 'Imported', type: 'raster', placement: 'top' });

      const state = useDocumentStore.getState();
      expect(state.layers.map((layer) => layer.name)).toEqual([
        'Background',
        'Layer 1',
        'Imported',
      ]);
      expect(state.activeLayerId).toBe(state.layers[2]!.id);
    });
  });

  describe('removeLayer', () => {
    beforeEach(() => {
      const store = useDocumentStore.getState();
      store.initDocument({ width: 800, height: 600, dpi: 72 });
      store.addLayer({ name: 'Layer 1', type: 'raster' });
      store.addLayer({ name: 'Layer 2', type: 'raster' });
    });

    it('should remove the specified layer', () => {
      const state = useDocumentStore.getState();
      const layerToRemove = state.layers[1];
      expect(layerToRemove).toBeDefined();

      state.removeLayer(layerToRemove!.id);

      expect(useDocumentStore.getState().layers).toHaveLength(2);
      expect(
        useDocumentStore.getState().layers.find((l) => l.id === layerToRemove!.id)
      ).toBeUndefined();
    });

    it('should update active layer when removing active layer', () => {
      const state = useDocumentStore.getState();
      const activeId = state.activeLayerId!;

      state.removeLayer(activeId);

      const newState = useDocumentStore.getState();
      expect(newState.activeLayerId).not.toBe(activeId);
      expect(newState.activeLayerId).not.toBeNull();
    });

    it('should not remove non-existent layer', () => {
      const state = useDocumentStore.getState();
      const initialCount = state.layers.length;

      state.removeLayer('non-existent-id');

      expect(useDocumentStore.getState().layers).toHaveLength(initialCount);
    });
  });

  describe('toggleLayerVisibility', () => {
    beforeEach(() => {
      useDocumentStore.getState().initDocument({ width: 800, height: 600, dpi: 72 });
    });

    it('should toggle layer visibility', () => {
      const state = useDocumentStore.getState();
      const firstLayer = state.layers[0];
      expect(firstLayer).toBeDefined();
      const layerId = firstLayer!.id;

      expect(firstLayer!.visible).toBe(true);

      state.toggleLayerVisibility(layerId);
      expect(useDocumentStore.getState().layers[0]!.visible).toBe(false);

      useDocumentStore.getState().toggleLayerVisibility(layerId);
      expect(useDocumentStore.getState().layers[0]!.visible).toBe(true);
    });
  });

  describe('setLayerOpacity', () => {
    beforeEach(() => {
      useDocumentStore.getState().initDocument({ width: 800, height: 600, dpi: 72 });
    });

    it('should set layer opacity', () => {
      const state = useDocumentStore.getState();
      const firstLayer = state.layers[0];
      expect(firstLayer).toBeDefined();
      const layerId = firstLayer!.id;

      state.setLayerOpacity(layerId, 50);

      expect(useDocumentStore.getState().layers[0]!.opacity).toBe(50);
    });

    it('should clamp opacity to valid range', () => {
      const state = useDocumentStore.getState();
      const firstLayer = state.layers[0];
      expect(firstLayer).toBeDefined();
      const layerId = firstLayer!.id;

      state.setLayerOpacity(layerId, 150);
      expect(useDocumentStore.getState().layers[0]!.opacity).toBe(100);

      state.setLayerOpacity(layerId, -10);
      expect(useDocumentStore.getState().layers[0]!.opacity).toBe(0);
    });
  });

  describe('setLayerBlendMode', () => {
    beforeEach(() => {
      useDocumentStore.getState().initDocument({ width: 800, height: 600, dpi: 72 });
    });

    it('should set layer blend mode', () => {
      const state = useDocumentStore.getState();
      const firstLayer = state.layers[0];
      expect(firstLayer).toBeDefined();
      const layerId = firstLayer!.id;

      state.setLayerBlendMode(layerId, 'multiply');

      expect(useDocumentStore.getState().layers[0]!.blendMode).toBe('multiply');
    });
  });

  describe('renameLayer', () => {
    beforeEach(() => {
      useDocumentStore.getState().initDocument({ width: 800, height: 600, dpi: 72 });
    });

    it('should rename the layer', () => {
      const state = useDocumentStore.getState();
      const firstLayer = state.layers[0];
      expect(firstLayer).toBeDefined();
      const layerId = firstLayer!.id;

      state.renameLayer(layerId, 'New Name');

      expect(useDocumentStore.getState().layers[0]!.name).toBe('New Name');
    });
  });

  describe('duplicateLayer', () => {
    beforeEach(() => {
      const store = useDocumentStore.getState();
      store.initDocument({ width: 800, height: 600, dpi: 72 });
      const backgroundId = useDocumentStore.getState().layers[0]?.id;
      expect(backgroundId).toBeDefined();
      if (backgroundId) {
        store.renameLayer(backgroundId, '主图层');
        store.setLayerBlendMode(backgroundId, 'multiply');
      }
    });

    it('should duplicate layer with lowercase copy suffix and same blend mode', () => {
      const store = useDocumentStore.getState();
      const source = store.layers[0];
      expect(source).toBeDefined();

      const duplicatedId = store.duplicateLayer(source!.id);
      expect(duplicatedId).toBeTruthy();

      const state = useDocumentStore.getState();
      const duplicated = state.layers.find((layer) => layer.id === duplicatedId);
      expect(duplicated).toBeDefined();
      expect(duplicated!.name).toBe('主图层 copy');
      expect(duplicated!.blendMode).toBe(source!.blendMode);
    });

    it('should insert duplicated layer above the active layer', () => {
      const store = useDocumentStore.getState();

      store.addLayer({ name: 'Layer 1', type: 'raster' });
      store.addLayer({ name: 'Layer 2', type: 'raster' });

      const backgroundId = useDocumentStore.getState().layers[0]!.id;
      const topLayerId = useDocumentStore.getState().layers[2]!.id;
      store.setActiveLayer(backgroundId);

      const duplicatedId = store.duplicateLayer(topLayerId);
      expect(duplicatedId).toBeTruthy();

      const state = useDocumentStore.getState();
      expect(state.layers.map((layer) => layer.name)).toEqual([
        '主图层',
        'Layer 2 copy',
        'Layer 1',
        'Layer 2',
      ]);
      expect(state.activeLayerId).toBe(duplicatedId);
    });
  });

  describe('moveLayer', () => {
    beforeEach(() => {
      const store = useDocumentStore.getState();
      store.initDocument({ width: 800, height: 600, dpi: 72 });
      store.addLayer({ name: 'Layer 1', type: 'raster' });
      store.addLayer({ name: 'Layer 2', type: 'raster' });
    });

    it('should move layer to new position', () => {
      const state = useDocumentStore.getState();
      const thirdLayer = state.layers[2];
      expect(thirdLayer).toBeDefined();
      const layerId = thirdLayer!.id;

      state.moveLayer(layerId, 0);

      const newState = useDocumentStore.getState();
      expect(newState.layers[0]!.id).toBe(layerId);
    });

    it('should not move if target is same position', () => {
      const state = useDocumentStore.getState();
      const originalOrder = state.layers.map((l) => l.id);

      const secondLayer = state.layers[1];
      expect(secondLayer).toBeDefined();
      state.moveLayer(secondLayer!.id, 1);

      const newOrder = useDocumentStore.getState().layers.map((l) => l.id);
      expect(newOrder).toEqual(originalOrder);
    });
  });

  describe('layer selection', () => {
    beforeEach(() => {
      const store = useDocumentStore.getState();
      store.initDocument({ width: 800, height: 600, dpi: 72 });
      store.addLayer({ name: 'Layer 1', type: 'raster' });
      store.addLayer({ name: 'Layer 2', type: 'raster' });
    });

    it('setLayerSelection should update selected ids, active and anchor', () => {
      const store = useDocumentStore.getState();
      const ids = store.layers.map((layer) => layer.id);
      const first = ids[0];
      const third = ids[2];
      expect(first).toBeDefined();
      expect(third).toBeDefined();

      store.setLayerSelection([first!, third!], third!, first!);

      const state = useDocumentStore.getState();
      expect(state.selectedLayerIds).toEqual([first!, third!]);
      expect(state.activeLayerId).toBe(third!);
      expect(state.layerSelectionAnchorId).toBe(first!);
    });
    it('should block layer switching while layer selection is locked', () => {
      const store = useDocumentStore.getState();
      const ids = store.layers.map((layer) => layer.id);
      const first = ids[0]!;
      const third = ids[2]!;

      store.setActiveLayer(third);
      store.setLayerSwitchLockedLayerId(third);

      store.setActiveLayer(first);
      store.setLayerSelection([first], first, first);
      store.clearLayerSelection();

      const lockedState = useDocumentStore.getState();
      expect(lockedState.activeLayerId).toBe(third);
      expect(lockedState.selectedLayerIds).toEqual([third]);
      expect(lockedState.layerSelectionAnchorId).toBe(third);

      lockedState.setLayerSwitchLockedLayerId(null);
      lockedState.setActiveLayer(first);

      expect(useDocumentStore.getState().activeLayerId).toBe(first);
    });

    it('should keep the locked layer active when adding or duplicating layers', () => {
      const store = useDocumentStore.getState();
      const lockedLayerId = store.layers[0]!.id;
      const sourceLayerId = store.layers[2]!.id;

      store.setActiveLayer(lockedLayerId);
      store.setLayerSwitchLockedLayerId(lockedLayerId);

      store.addLayer({ name: 'New while locked', type: 'raster' });
      const duplicatedId = store.duplicateLayer(sourceLayerId);

      const state = useDocumentStore.getState();
      expect(duplicatedId).toBeTruthy();
      expect(state.activeLayerId).toBe(lockedLayerId);
      expect(state.selectedLayerIds).toEqual([lockedLayerId]);
    });
  });

  describe('moveLayers', () => {
    beforeEach(() => {
      const store = useDocumentStore.getState();
      store.initDocument({ width: 800, height: 600, dpi: 72 });
      store.addLayer({ name: 'Layer 1', type: 'raster' });
      store.addLayer({ name: 'Layer 2', type: 'raster' });
      store.addLayer({ name: 'Layer 3', type: 'raster' });
    });

    it('moves selected layers as a block while keeping their relative order', () => {
      const store = useDocumentStore.getState();
      const orderBefore = store.layers.map((layer) => layer.id);
      const movingIds = [orderBefore[1], orderBefore[2]].filter(Boolean) as string[];
      expect(movingIds).toHaveLength(2);

      store.moveLayers(movingIds, 0);

      const orderAfter = useDocumentStore.getState().layers.map((layer) => layer.id);
      expect(orderAfter.slice(0, 2)).toEqual(movingIds);
      expect(orderAfter).toHaveLength(orderBefore.length);
    });
  });
});
