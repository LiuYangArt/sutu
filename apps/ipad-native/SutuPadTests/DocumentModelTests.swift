import Testing
@testable import SutuPad

@MainActor
struct DocumentModelTests {
    @Test
    func deleteActiveLayerKeepsOneDrawableLayer() {
        let document = DocumentModel()

        document.deleteActiveLayer()

        #expect(document.layers.count == 1)
        #expect(document.activeLayerId == document.layers[0].id)
    }

    @Test
    func deleteActiveLayerSelectsNeighbor() {
        let document = DocumentModel()
        let baseLayerId = document.activeLayerId
        document.addLayer()

        document.deleteActiveLayer()

        #expect(document.layers.count == 1)
        #expect(document.activeLayerId == baseLayerId)
    }

    @Test
    func layerOpacityIsClamped() {
        let document = DocumentModel()
        let layerId = document.activeLayerId

        document.setOpacity(layerId: layerId, opacity: 2)
        #expect(document.activeLayer?.opacity == 1)

        document.setOpacity(layerId: layerId, opacity: -1)
        #expect(document.activeLayer?.opacity == 0)
    }

    @Test
    func moveActiveLayerKeepsSelection() {
        let document = DocumentModel()
        document.addLayer()
        let activeLayerId = document.activeLayerId

        document.moveActiveLayerDown()

        #expect(document.layers[0].id == activeLayerId)
        #expect(document.activeLayerId == activeLayerId)
    }

    @Test
    func undoRedoLayerAddRestoresLayerStack() {
        let document = DocumentModel()
        let baseLayerId = document.activeLayerId

        document.addLayer()
        let addedLayerId = document.activeLayerId
        document.undo()

        #expect(document.layers.count == 1)
        #expect(document.activeLayerId == baseLayerId)

        document.redo()

        #expect(document.layers.count == 2)
        #expect(document.activeLayerId == addedLayerId)
    }

    @Test
    func undoRedoLayerOpacityRestoresValues() {
        let document = DocumentModel()
        let layerId = document.activeLayerId

        document.setOpacity(layerId: layerId, opacity: 0.4)
        document.undo()

        #expect(document.activeLayer?.opacity == 1)

        document.redo()

        #expect(document.activeLayer?.opacity == 0.4)
    }

    @Test
    func undoRedoLayerVisibilityRestoresValues() {
        let document = DocumentModel()
        let layerId = document.activeLayerId

        document.setVisibility(layerId: layerId, isVisible: false)
        document.undo()

        #expect(document.activeLayer?.isVisible == true)

        document.redo()

        #expect(document.activeLayer?.isVisible == false)
    }

    @Test
    func undoRedoLayerOrderRestoresStack() {
        let document = DocumentModel()
        let baseLayerId = document.activeLayerId
        document.addLayer()
        let secondLayerId = document.activeLayerId
        document.moveActiveLayerDown()

        #expect(document.layers.map(\.id) == [secondLayerId, baseLayerId])

        document.undo()

        #expect(document.layers.map(\.id) == [baseLayerId, secondLayerId])
        #expect(document.activeLayerId == secondLayerId)

        document.redo()

        #expect(document.layers.map(\.id) == [secondLayerId, baseLayerId])
        #expect(document.activeLayerId == secondLayerId)
    }

    @Test
    func undoRedoLayerDeleteRestoresLayerStack() {
        let document = DocumentModel()
        document.addLayer()
        let deletedLayerId = document.activeLayerId
        let baseLayerId = document.layers[0].id

        document.deleteActiveLayer()
        #expect(document.layers.count == 1)
        #expect(document.activeLayerId == baseLayerId)

        document.undo()
        #expect(document.layers.count == 2)
        #expect(document.activeLayerId == deletedLayerId)

        document.redo()
        #expect(document.layers.count == 1)
        #expect(document.activeLayerId == baseLayerId)
    }
}
