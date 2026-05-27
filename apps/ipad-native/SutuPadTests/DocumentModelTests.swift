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
}

