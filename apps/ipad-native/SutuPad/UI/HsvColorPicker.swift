import SwiftUI

struct HsvColorPicker: View {
    @Binding var color: BrushColor

    var body: some View {
        let hsv = color.hsv
        HStack(spacing: 10) {
            SaturationValueSquare(hsv: hsv) { saturation, value in
                color = BrushColor(hsv: HSVColor(hue: hsv.hue, saturation: saturation, value: value))
            }
            .frame(width: 174, height: 174)

            HueSlider(hue: hsv.hue) { hue in
                color = BrushColor(hsv: HSVColor(hue: hue, saturation: hsv.saturation, value: hsv.value))
            }
            .frame(width: 22, height: 174)
        }
        .accessibilityLabel("Color")
    }
}

private struct SaturationValueSquare: View {
    let hsv: HSVColor
    let update: (Float, Float) -> Void

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let x = CGFloat(hsv.saturation) * size.width
            let y = CGFloat(1 - hsv.value) * size.height

            ZStack(alignment: .topLeading) {
                Color(hue: Double(hsv.hue), saturation: 1, brightness: 1)
                LinearGradient(colors: [.white, .white.opacity(0)], startPoint: .leading, endPoint: .trailing)
                LinearGradient(colors: [.black.opacity(0), .black], startPoint: .top, endPoint: .bottom)
                Circle()
                    .stroke(.white, lineWidth: 2)
                    .shadow(color: .black.opacity(0.65), radius: 1, x: 0, y: 1)
                    .frame(width: 16, height: 16)
                    .position(x: x, y: y)
            }
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).stroke(.white.opacity(0.18), lineWidth: 1))
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { gesture in
                update(
                    Float(clamp(gesture.location.x / size.width)),
                    Float(1 - clamp(gesture.location.y / size.height))
                )
            })
        }
    }
}

private struct HueSlider: View {
    let hue: Float
    let update: (Float) -> Void

    var body: some View {
        GeometryReader { proxy in
            let height = proxy.size.height
            let y = CGFloat(hue) * height

            ZStack(alignment: .top) {
                LinearGradient(
                    colors: stride(from: 0.0, through: 1.0, by: 1.0 / 6.0).map {
                        Color(hue: $0, saturation: 1, brightness: 1)
                    },
                    startPoint: .top,
                    endPoint: .bottom
                )
                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))

                RoundedRectangle(cornerRadius: 3, style: .continuous)
                    .stroke(.white, lineWidth: 2)
                    .shadow(color: .black.opacity(0.55), radius: 1, x: 0, y: 1)
                    .frame(width: proxy.size.width + 6, height: 8)
                    .position(x: proxy.size.width * 0.5, y: y)
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { gesture in
                update(Float(clamp(gesture.location.y / height)))
            })
        }
    }
}

private func clamp(_ value: CGFloat) -> CGFloat {
    min(max(value, 0), 1)
}
