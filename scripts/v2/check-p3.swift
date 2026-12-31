import CoreGraphics
import Foundation
import ImageIO

let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL, nil)!
let image = CGImageSourceCreateImageAtIndex(src, 0, nil)!
let p = image.colorSpace!
print(p, p.name as Any)
var bytes = [UInt8](repeating: 0, count: 16)
bytes.withUnsafeMutableBytes { buffer in
  let ctx = CGContext(
    data: buffer.baseAddress, width: 4, height: 1, bitsPerComponent: 8, bytesPerRow: 16,
    space: CGColorSpace(name: CGColorSpace.sRGB)!,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.draw(image, in: CGRect(x: 0, y: 0, width: 4, height: 1))
}
print(bytes)
// Clipping and quantization at the green primary amplify 8-bit roundoff on the return trip.
precondition(p != CGColorSpace(name: CGColorSpace.sRGB)!)
precondition(
  bytes[0...3] == [255, 0, 0, 255] && bytes[4] <= 6
    && bytes[5...15] == [255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 74])
