import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Draws the fixed fictional demo persona in the Basel event specimen layout.
enum SelfieSpecimen {
    static let passport = DemoPassport(givenName: "Mira", surname: "Rhein", documentID: "TST009901")

    enum RenderError: Error { case unreadablePortrait, drawingFailed }

    static func render(portraitJPEG: Data) throws -> Data {
        guard let source = CGImageSourceCreateWithData(portraitJPEG as CFData, nil),
              let portrait = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1200
              ] as CFDictionary) else { throw RenderError.unreadablePortrait }

        let width = 1017, height = 644
        guard let canvas = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                     bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                     bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw RenderError.drawingFailed
        }
        let ink = CGColor(red: 0.05, green: 0.14, blue: 0.20, alpha: 1)
        let muted = CGColor(red: 0.17, green: 0.35, blue: 0.43, alpha: 1)
        let accent = CGColor(red: 0.62, green: 0.12, blue: 0.18, alpha: 1)
        canvas.setFillColor(CGColor(red: 0.93, green: 0.96, blue: 0.97, alpha: 1))
        canvas.fill(CGRect(x: 0, y: 0, width: width, height: height))
        func label(_ string: String, x: CGFloat, baseline: CGFloat, size: CGFloat,
                   color: CGColor, maxWidth: CGFloat, bold: Bool = false) {
            let attributes = [
                kCTFontAttributeName: CTFontCreateWithName((bold ? "HelveticaNeue-Bold" : "HelveticaNeue") as CFString, size, nil),
                kCTForegroundColorAttributeName: color
            ] as CFDictionary
            let line = CTLineCreateWithAttributedString(CFAttributedStringCreate(nil, string as CFString, attributes))
            canvas.saveGState()
            canvas.translateBy(x: x, y: CGFloat(height) - baseline)
            let measured = CTLineGetTypographicBounds(line, nil, nil, nil)
            let scale = min(1, maxWidth / max(1, measured))
            canvas.scaleBy(x: scale, y: scale)
            canvas.textPosition = .zero
            CTLineDraw(line, canvas)
            canvas.restoreGState()
        }
        label("SCHWEIZ SUISSE SVIZZERA SVIZRA SWITZERLAND", x: 44, baseline: 55, size: 39, color: ink, maxWidth: 930)

        let frame = CGRect(x: 28, y: 137, width: 330, height: 416)
        let factor = max(frame.width / CGFloat(portrait.width), frame.height / CGFloat(portrait.height))
        let size = CGSize(width: CGFloat(portrait.width) * factor, height: CGFloat(portrait.height) * factor)
        canvas.saveGState()
        canvas.clip(to: frame)
        canvas.interpolationQuality = .high
        canvas.draw(portrait, in: CGRect(x: frame.midX - size.width / 2, y: frame.midY - size.height / 2,
                                         width: size.width, height: size.height))
        canvas.restoreGState()
        label("HackApertus · Basel", x: 383, baseline: 111, size: 25, color: ink, maxWidth: 345, bold: true)
        label(passport.documentID, x: 775, baseline: 109, size: 31, color: ink, maxWidth: 187, bold: true)
        label("SPECIMEN", x: 383, baseline: 215, size: 61, color: accent, maxWidth: 580, bold: true)
        label("Fictional demo identity", x: 383, baseline: 259, size: 26, color: muted, maxWidth: 580)
        label("Name · Nom · Cognome · Num · Surname", x: 383, baseline: 315, size: 18, color: muted, maxWidth: 600)
        label(passport.surname.uppercased(), x: 383, baseline: 351, size: 30, color: ink, maxWidth: 600, bold: true)
        label("Vorname(n) · Prénom(s) · Nome(i) · Prenum(s) · Given name(s)", x: 383, baseline: 395, size: 18, color: muted, maxWidth: 600)
        label(passport.givenName.uppercased(), x: 383, baseline: 431, size: 30, color: ink, maxWidth: 600, bold: true)
        label("Geburtsdatum · Date of birth", x: 383, baseline: 570, size: 18, color: muted, maxWidth: 290)
        label("Gültig bis · Date of expiry", x: 705, baseline: 570, size: 18, color: muted, maxWidth: 260)
        label("12.04.1994", x: 383, baseline: 611, size: 30, color: ink, maxWidth: 280, bold: true)
        label("31-12-2099", x: 705, baseline: 611, size: 30, color: ink, maxWidth: 250, bold: true)
        label("NO REAL ID · SPECIMEN", x: 44, baseline: 611, size: 25, color: accent, maxWidth: 283, bold: true)

        let data = NSMutableData()
        guard let card = canvas.makeImage(),
              let output = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw RenderError.drawingFailed
        }
        CGImageDestinationAddImage(output, card, [kCGImageDestinationLossyCompressionQuality: 0.94] as CFDictionary)
        guard CGImageDestinationFinalize(output) else { throw RenderError.drawingFailed }
        return data as Data
    }
}
