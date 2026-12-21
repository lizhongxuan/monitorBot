import AppKit

// Render the existing workbench mark from web/monitor/index.html at each macOS icon size.
let output = URL(fileURLWithPath: CommandLine.arguments[1])
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let px = size * scale
        let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        let graphics = NSGraphicsContext(bitmapImageRep: image)!
        NSGraphicsContext.current = graphics
        let ctx = graphics.cgContext
        ctx.scaleBy(x: CGFloat(px) / 40, y: CGFloat(px) / 40)
        ctx.translateBy(x: 4, y: 4)
        ctx.setShadow(offset: CGSize(width: 0, height: -0.6), blur: CGFloat(px) / 40, color: NSColor.black.withAlphaComponent(0.2).cgColor)
        ctx.setFillColor(red: 0.333, green: 0.275, blue: 0.863, alpha: 1)
        ctx.addPath(CGPath(roundedRect: CGRect(x: 0, y: 0, width: 32, height: 32), cornerWidth: 8, cornerHeight: 8, transform: nil))
        ctx.fillPath()
        ctx.setShadow(offset: .zero, blur: 0, color: nil)
        ctx.setStrokeColor(NSColor.white.cgColor)
        ctx.setLineWidth(2.5)
        ctx.setLineJoin(.round)
        ctx.setLineCap(.round)
        ctx.addLines(between: [CGPoint(x: 4, y: 16), CGPoint(x: 10, y: 16), CGPoint(x: 14, y: 27),
                              CGPoint(x: 19, y: 5), CGPoint(x: 23, y: 16), CGPoint(x: 28, y: 16)])
        ctx.strokePath()
        let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        try image.representation(using: .png, properties: [:])!.write(to: output.appendingPathComponent(name))
    }
}
