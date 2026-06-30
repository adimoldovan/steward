#!/usr/bin/env swift
//
// GenerateAppIcon.swift
// Renders the Steward app icon — a glassy "Liquid Glass" compass / command hub —
// at every size macOS needs, straight into the AppIcon.appiconset.
//
// Run from the repo root:  swift Tools/GenerateAppIcon.swift
//
// The whole icon is drawn in a 1024-unit coordinate space and scaled per output
// size, so every PNG is rendered natively (crisp at 16pt as well as 512pt@2x).

import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

// MARK: - Output sizes (pixel dimensions macOS expects in the appiconset)

let sizes: [Int] = [16, 32, 64, 128, 256, 512, 1024]

// Anchor output to this file's location (repo root is Tools/..) rather than the
// current working directory, so the script is safe to run from anywhere.
let repoRoot = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()  // Tools/
    .deletingLastPathComponent()  // repo root
let assetsDir = repoRoot
    .appendingPathComponent("Steward/Assets.xcassets")
    .path

// MARK: - Helpers

let space = CGColorSpaceCreateDeviceRGB()

func color(_ r: Double, _ g: Double, _ b: Double, _ a: Double = 1) -> CGColor {
    CGColor(colorSpace: space, components: [CGFloat(r / 255), CGFloat(g / 255), CGFloat(b / 255), CGFloat(a)])!
}

// MARK: - Variants
//
// Only the frosted tile changes between builds; the compass rose, hub, and cyan
// accent stay constant so both icons read as the same mark, just a different
// shade in the dock. Production is the original slate-blue; the dev build wears a
// violet tile so a Debug run is obvious next to the installed Release app.

struct Palette {
    let assetName: String           // .appiconset folder name
    let shadowFill: CGColor         // fill behind the drop shadow
    let tileStops: [(CGFloat, CGColor)]  // vertical tile gradient, bottom→top
}

let prod = Palette(
    assetName: "AppIcon",
    shadowFill: color(42, 54, 88),
    tileStops: [
        (0.0, color(34, 44, 74)),
        (0.55, color(46, 62, 108)),
        (1.0, color(74, 108, 168)),
    ]
)

let dev = Palette(
    assetName: "AppIcon-Dev",
    shadowFill: color(66, 48, 96),
    tileStops: [
        (0.0, color(52, 36, 82)),
        (0.55, color(78, 54, 124)),
        (1.0, color(128, 96, 190)),
    ]
)

// Select variant(s) from the first CLI arg: "prod", "dev", or omit for both.
let variantArg = CommandLine.arguments.dropFirst().first?.lowercased()
let palettes: [Palette]
switch variantArg {
case "prod": palettes = [prod]
case "dev": palettes = [dev]
case nil, "all", "both": palettes = [prod, dev]
default:
    fputs("usage: swift Tools/GenerateAppIcon.swift [prod|dev|all]\n", stderr)
    exit(2)
}

/// Linear gradient between stops, drawn within the current clip.
func linear(_ ctx: CGContext, _ stops: [(CGFloat, CGColor)], from: CGPoint, to: CGPoint) {
    let colors = stops.map { $0.1 } as CFArray
    let locs = stops.map { $0.0 }
    let g = CGGradient(colorsSpace: space, colors: colors, locations: locs)!
    ctx.drawLinearGradient(g, start: from, end: to, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
}

func radial(_ ctx: CGContext, _ stops: [(CGFloat, CGColor)], center: CGPoint, radius: CGFloat) {
    let colors = stops.map { $0.1 } as CFArray
    let locs = stops.map { $0.0 }
    let g = CGGradient(colorsSpace: space, colors: colors, locations: locs)!
    ctx.drawRadialGradient(g, startCenter: center, startRadius: 0, endCenter: center, endRadius: radius, options: [.drawsAfterEndLocation])
}

func point(angleDeg: CGFloat, radius: CGFloat, center: CGPoint) -> CGPoint {
    let a = angleDeg * .pi / 180
    return CGPoint(x: center.x + cos(a) * radius, y: center.y + sin(a) * radius)
}

// MARK: - The drawing (all coordinates in a 1024 x 1024 space)

func drawIcon(_ ctx: CGContext, px: Int, palette: Palette) {
    // Fine detail (thin bezel ticks, thin rims) only survives at larger sizes;
    // below 128px we drop it so the mark reads as a bold compass, not noise.
    let detail = px >= 128
    let W: CGFloat = 1024
    let center = CGPoint(x: W / 2, y: W / 2)

    // --- Tile: a frosted squircle with an ~8% transparent margin. ---
    let margin: CGFloat = 84
    let tileRect = CGRect(x: margin, y: margin, width: W - 2 * margin, height: W - 2 * margin)
    let corner: CGFloat = tileRect.width * 0.2237
    let tilePath = CGPath(roundedRect: tileRect, cornerWidth: corner, cornerHeight: corner, transform: nil)

    // Soft drop shadow beneath the slab.
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -18), blur: 48, color: color(8, 14, 30, 0.55))
    ctx.addPath(tilePath)
    ctx.setFillColor(palette.shadowFill)
    ctx.fillPath()
    ctx.restoreGState()

    // Tile gradient: deep slate-blue at the bottom, lighter sky toward the top.
    ctx.saveGState()
    ctx.addPath(tilePath)
    ctx.clip()
    linear(ctx, palette.tileStops,
           from: CGPoint(x: 0, y: tileRect.minY), to: CGPoint(x: 0, y: tileRect.maxY))

    // Top inner highlight — the lit top edge of a thick glass slab.
    linear(ctx, [
        (0.0, color(255, 255, 255, 0.0)),
        (0.85, color(255, 255, 255, 0.0)),
        (1.0, color(220, 235, 255, 0.45)),
    ], from: CGPoint(x: 0, y: tileRect.minY), to: CGPoint(x: 0, y: tileRect.maxY))

    // Subtle bottom inner shadow for depth.
    linear(ctx, [
        (0.0, color(10, 16, 36, 0.5)),
        (0.18, color(10, 16, 36, 0.0)),
    ], from: CGPoint(x: 0, y: tileRect.minY), to: CGPoint(x: 0, y: tileRect.maxY))
    ctx.restoreGState()

    // Thin bright rim around the tile.
    ctx.saveGState()
    ctx.addPath(tilePath)
    ctx.setLineWidth(3)
    ctx.setStrokeColor(color(210, 228, 255, 0.35))
    ctx.strokePath()
    ctx.restoreGState()

    // --- Compass glass disc ---
    let discR: CGFloat = 300
    let disc = CGPath(ellipseIn: CGRect(x: center.x - discR, y: center.y - discR, width: discR * 2, height: discR * 2), transform: nil)

    // Refractive disc body.
    ctx.saveGState()
    ctx.addPath(disc)
    ctx.clip()
    radial(ctx, [
        (0.0, color(225, 240, 255, 0.30)),
        (0.6, color(150, 185, 240, 0.14)),
        (1.0, color(120, 160, 220, 0.04)),
    ], center: CGPoint(x: center.x, y: center.y + 40), radius: discR)
    ctx.restoreGState()

    // Bezel tick marks just inside the rim (8, at 45° steps) — large sizes only.
    if detail {
        ctx.saveGState()
        ctx.setLineCap(.round)
        for i in 0..<8 {
            let ang = CGFloat(i) * 45
            let isCardinal = i % 2 == 0
            let inner = point(angleDeg: ang, radius: discR - 34, center: center)
            let outer = point(angleDeg: ang, radius: discR - (isCardinal ? 8 : 18), center: center)
            ctx.move(to: inner)
            ctx.addLine(to: outer)
            ctx.setLineWidth(isCardinal ? 9 : 5)
            ctx.setStrokeColor(color(220, 236, 255, isCardinal ? 0.7 : 0.4))
            ctx.strokePath()
        }
        ctx.restoreGState()
    }

    // --- Compass rose: a 4-point star. North spike picked out in cyan. ---
    // A chunky inner radius keeps all four arms legible even at 16px.
    let outerR: CGFloat = 252
    let innerR: CGFloat = 112
    let north = point(angleDeg: 90, radius: outerR, center: center)
    let east  = point(angleDeg: 0, radius: outerR, center: center)
    let south = point(angleDeg: 270, radius: outerR, center: center)
    let west  = point(angleDeg: 180, radius: outerR, center: center)
    let nNE = point(angleDeg: 45, radius: innerR, center: center)
    let nNW = point(angleDeg: 135, radius: innerR, center: center)
    let nSW = point(angleDeg: 225, radius: innerR, center: center)
    let nSE = point(angleDeg: 315, radius: innerR, center: center)

    let star = CGMutablePath()
    star.move(to: north)
    star.addLine(to: nNE)
    star.addLine(to: east)
    star.addLine(to: nSE)
    star.addLine(to: south)
    star.addLine(to: nSW)
    star.addLine(to: west)
    star.addLine(to: nNW)
    star.closeSubpath()

    // Cool-glass body of the star with a soft vertical sheen.
    ctx.saveGState()
    ctx.addPath(star)
    ctx.clip()
    linear(ctx, [
        (0.0, color(150, 180, 225, 0.9)),
        (0.5, color(225, 240, 255, 1.0)),
        (1.0, color(255, 255, 255, 1.0)),
    ], from: CGPoint(x: 0, y: center.y - outerR), to: CGPoint(x: 0, y: center.y + outerR))
    ctx.restoreGState()

    // North spike highlighted in cyan (the accent).
    let northSpike = CGMutablePath()
    northSpike.move(to: north)
    northSpike.addLine(to: nNE)
    northSpike.addLine(to: nNW)
    northSpike.closeSubpath()
    ctx.saveGState()
    ctx.addPath(northSpike)
    ctx.clip()
    linear(ctx, [
        (0.0, color(51, 214, 255, 1.0)),
        (1.0, color(120, 236, 255, 1.0)),
    ], from: north, to: center)
    ctx.restoreGState()

    // Crisp outline on the star.
    ctx.saveGState()
    ctx.addPath(star)
    ctx.setLineWidth(3)
    ctx.setLineJoin(.round)
    ctx.setStrokeColor(color(255, 255, 255, 0.55))
    ctx.strokePath()
    ctx.restoreGState()

    // --- Center hub: a luminous core. ---
    let hubR: CGFloat = 40
    ctx.saveGState()
    radial(ctx, [
        (0.0, color(255, 255, 255, 1.0)),
        (0.45, color(180, 235, 255, 1.0)),
        (1.0, color(70, 150, 220, 0.0)),
    ], center: center, radius: hubR * 1.6)
    ctx.restoreGState()
    ctx.saveGState()
    ctx.addPath(CGPath(ellipseIn: CGRect(x: center.x - hubR * 0.42, y: center.y - hubR * 0.42, width: hubR * 0.84, height: hubR * 0.84), transform: nil))
    ctx.setFillColor(color(255, 255, 255, 0.95))
    ctx.fillPath()
    ctx.restoreGState()

    // --- Bright rim around the glass disc. ---
    ctx.saveGState()
    ctx.addPath(disc)
    ctx.setLineWidth(7)
    ctx.setStrokeColor(color(235, 245, 255, 0.85))
    ctx.strokePath()
    ctx.addPath(disc)
    ctx.setLineWidth(2)
    ctx.setStrokeColor(color(51, 214, 255, 0.5))
    ctx.strokePath()
    ctx.restoreGState()

    // --- Liquid-glass specular sheen across the upper-left of the disc. ---
    ctx.saveGState()
    ctx.addPath(disc)
    ctx.clip()
    let sheenCenter = CGPoint(x: center.x - 120, y: center.y + 150)
    radial(ctx, [
        (0.0, color(255, 255, 255, 0.5)),
        (1.0, color(255, 255, 255, 0.0)),
    ], center: sheenCenter, radius: 300)
    ctx.restoreGState()
}

// MARK: - Render each size and write PNGs

func render(size px: Int, palette: Palette) -> CGImage? {
    guard let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8,
                              bytesPerRow: 0, space: space,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    ctx.interpolationQuality = .high
    let scale = CGFloat(px) / 1024
    ctx.scaleBy(x: scale, y: scale)
    drawIcon(ctx, px: px, palette: palette)
    return ctx.makeImage()
}

func write(_ image: CGImage, to path: String) {
    let url = URL(fileURLWithPath: path)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fputs("Failed to create destination for \(path)\n", stderr); return
    }
    CGImageDestinationAddImage(dest, image, nil)
    if !CGImageDestinationFinalize(dest) {
        fputs("Failed to write \(path)\n", stderr)
    }
}

// Shared image manifest — both appiconsets index the same filenames.
let contentsJSON = """
{
  "images" : [
    { "idiom" : "mac", "scale" : "1x", "size" : "16x16", "filename" : "icon_16.png" },
    { "idiom" : "mac", "scale" : "2x", "size" : "16x16", "filename" : "icon_32.png" },
    { "idiom" : "mac", "scale" : "1x", "size" : "32x32", "filename" : "icon_32.png" },
    { "idiom" : "mac", "scale" : "2x", "size" : "32x32", "filename" : "icon_64.png" },
    { "idiom" : "mac", "scale" : "1x", "size" : "128x128", "filename" : "icon_128.png" },
    { "idiom" : "mac", "scale" : "2x", "size" : "128x128", "filename" : "icon_256.png" },
    { "idiom" : "mac", "scale" : "1x", "size" : "256x256", "filename" : "icon_256.png" },
    { "idiom" : "mac", "scale" : "2x", "size" : "256x256", "filename" : "icon_512.png" },
    { "idiom" : "mac", "scale" : "1x", "size" : "512x512", "filename" : "icon_512.png" },
    { "idiom" : "mac", "scale" : "2x", "size" : "512x512", "filename" : "icon_1024.png" }
  ],
  "info" : { "author" : "xcode", "version" : 1 }
}

"""

let fm = FileManager.default

for palette in palettes {
    let outputDir = "\(assetsDir)/\(palette.assetName).appiconset"
    try? fm.createDirectory(atPath: outputDir, withIntermediateDirectories: true)
    try? contentsJSON.write(toFile: "\(outputDir)/Contents.json", atomically: true, encoding: .utf8)

    for px in sizes {
        guard let img = render(size: px, palette: palette) else { fputs("render failed at \(px)\n", stderr); continue }
        let path = "\(outputDir)/icon_\(px).png"
        write(img, to: path)
        print("wrote \(path)")
    }
}
print("done")
