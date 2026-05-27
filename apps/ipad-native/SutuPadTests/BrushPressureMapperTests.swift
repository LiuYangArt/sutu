import Testing
@testable import SutuPad

struct BrushPressureMapperTests {
    @Test
    func pressureDisabledKeepsConstantParameters() {
        let settings = BrushSettings(
            size: 40,
            opacity: 0.8,
            flow: 0.5,
            pressureSizeEnabled: false,
            pressureOpacityEnabled: false,
            pressureFlowEnabled: false
        )

        let light = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 0.1)
        let heavy = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 1)

        #expect(light.size == 40)
        #expect(heavy.size == 40)
        #expect(light.opacity == 0.8)
        #expect(heavy.opacity == 0.8)
        #expect(light.flow == 0.5)
        #expect(heavy.flow == 0.5)
    }

    @Test
    func pressureEnabledScalesParametersContinuously() {
        let settings = BrushSettings(size: 40, opacity: 0.8, flow: 0.5)

        let light = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 0.1)
        let heavy = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 1)

        #expect(light.size < heavy.size)
        #expect(light.opacity < heavy.opacity)
        #expect(light.flow < heavy.flow)
        #expect(heavy.size == 40)
        #expect(heavy.opacity == 0.8)
        #expect(heavy.flow == 0.5)
    }

    @Test
    func pressureOpacityIsPerDabRelativeToStrokeOpacity() {
        let settings = BrushSettings(
            size: 40,
            opacity: 0.8,
            flow: 0.5,
            pressureSizeEnabled: false,
            pressureOpacityEnabled: true,
            pressureFlowEnabled: false
        )

        let light = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 0.1)
        let heavy = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 1)

        #expect(light.opacity < settings.opacity)
        #expect(heavy.opacity == settings.opacity)
        #expect(light.flow == settings.flow)
        #expect(heavy.flow == settings.flow)
    }

    @Test
    func opacityPressureDoesNotChangeFlowWhenFlowPressureIsDisabled() {
        let settings = BrushSettings(
            size: 40,
            opacity: 0.7,
            flow: 0.35,
            pressureSizeEnabled: false,
            pressureOpacityEnabled: true,
            pressureFlowEnabled: false
        )

        let light = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 0.1)
        let heavy = BrushPressureMapper.effectiveParameters(settings: settings, pressure: 1)

        #expect(light.opacity < heavy.opacity)
        #expect(light.flow == settings.flow)
        #expect(heavy.flow == settings.flow)
    }

}
