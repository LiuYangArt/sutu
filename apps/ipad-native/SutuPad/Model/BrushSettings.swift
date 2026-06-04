import SwiftUI

struct BrushSettings: Equatable {
    var size: Float = 18
    var opacity: Float = 0.92
    var flow: Float = 0.65
    var color = BrushColor(red: 0.02, green: 0.018, blue: 0.016)
    var pressureSizeEnabled = true
    var pressureOpacityEnabled = true
    var pressureFlowEnabled = true
    var strokeSmoothingEnabled = true
    var strokeBaseSmoothingEnabled = false
    var strokeMutableRadiusScreen: Float = 84
    var strokeFitErrorScreen: Float = 4.5
    var strokeTailStability: Float = 0.55
}

struct BrushColor: Equatable {
    var red: Float
    var green: Float
    var blue: Float

    var swiftUIColor: Color {
        Color(red: Double(red), green: Double(green), blue: Double(blue))
    }

    var hsv: HSVColor {
        let maxValue = Swift.max(red, green, blue)
        let minValue = Swift.min(red, green, blue)
        let delta = maxValue - minValue
        let hue: Float

        if delta == 0 {
            hue = 0
        } else if maxValue == red {
            hue = ((green - blue) / delta).truncatingRemainder(dividingBy: 6) / 6
        } else if maxValue == green {
            hue = (((blue - red) / delta) + 2) / 6
        } else {
            hue = (((red - green) / delta) + 4) / 6
        }

        return HSVColor(
            hue: hue < 0 ? hue + 1 : hue,
            saturation: maxValue == 0 ? 0 : delta / maxValue,
            value: maxValue
        )
    }

    init(red: Float, green: Float, blue: Float) {
        self.red = red
        self.green = green
        self.blue = blue
    }

    init(hsv: HSVColor) {
        let hue = hsv.hue * 6
        let chroma = hsv.value * hsv.saturation
        let x = chroma * (1 - abs(hue.truncatingRemainder(dividingBy: 2) - 1))
        let match = hsv.value - chroma
        let rgb: (Float, Float, Float)

        switch hue {
        case 0..<1: rgb = (chroma, x, 0)
        case 1..<2: rgb = (x, chroma, 0)
        case 2..<3: rgb = (0, chroma, x)
        case 3..<4: rgb = (0, x, chroma)
        case 4..<5: rgb = (x, 0, chroma)
        default: rgb = (chroma, 0, x)
        }

        self.red = rgb.0 + match
        self.green = rgb.1 + match
        self.blue = rgb.2 + match
    }
}

struct HSVColor: Equatable {
    var hue: Float
    var saturation: Float
    var value: Float
}

struct EffectiveBrushParameters: Equatable {
    var size: Float
    var opacity: Float
    var flow: Float
    var color: BrushColor
}

enum BrushPressureMapper {
    static func effectiveParameters(settings: BrushSettings, pressure rawPressure: Float) -> EffectiveBrushParameters {
        let pressure = clamp(rawPressure, min: 0.05, max: 1)
        let sizeScale = settings.pressureSizeEnabled ? 0.25 + pressure * 0.75 : 1
        let opacityScale = settings.pressureOpacityEnabled ? 0.2 + pressure * 0.8 : 1
        let flowScale = settings.pressureFlowEnabled ? 0.25 + pressure * 0.75 : 1

        return EffectiveBrushParameters(
            size: max(1, settings.size * sizeScale),
            opacity: clamp(settings.opacity * opacityScale, min: 0, max: 1),
            flow: clamp(settings.flow * flowScale, min: 0, max: 1),
            color: settings.color
        )
    }

    private static func clamp(_ value: Float, min lowerBound: Float, max upperBound: Float) -> Float {
        Swift.min(Swift.max(value, lowerBound), upperBound)
    }
}
