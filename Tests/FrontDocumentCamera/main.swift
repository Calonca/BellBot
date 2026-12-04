import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

enum FixtureError: Error { case unexpectedResult }

func fixture(_ path: String) -> CGImage {
    let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil)!
    return CGImageSourceCreateImageAtIndex(source, 0, nil)!
}
let specimen = fixture("Tests/HelblingScanner/alex-morgan.png")
let face = fixture("Tests/SignedArrivalChecks/Fixtures/subject-a-passport.jpg")

func capture(printedFace: Bool, blank: Bool = false) throws -> DocumentPageReader.Side {
    let ctx = CGContext(data: nil, width: 1650, height: 940, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    ctx.setFillColor(gray: 0.12, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: 1650, height: 940))
    ctx.draw(face, in: CGRect(x: 0, y: 280, width: 250, height: 250))
    let page = CGRect(x: 315, y: 148, width: 1017, height: 644)
    if blank {
        ctx.setFillColor(gray: 0.95, alpha: 1)
        ctx.fill(page)
    } else {
        ctx.draw(specimen, in: page)
        if printedFace { ctx.draw(face, in: CGRect(x: 340, y: 315, width: 322, height: 322)) }
    }
    let encoded = NSMutableData()
    let output = CGImageDestinationCreateWithData(encoded, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(output, ctx.makeImage()!, nil)
    guard CGImageDestinationFinalize(output) else { throw FixtureError.unexpectedResult }
    return try DocumentPageReader.read(encoded as Data)
}

let front = try capture(printedFace: true)
let reverse = try capture(printedFace: false, blank: true)
let (record, crop) = try front.completed(with: reverse)
guard record.guestName == "Alex Morgan", !crop.isEmpty else { throw FixtureError.unexpectedResult }
do {
    _ = try front.completed(with: front)
    throw FixtureError.unexpectedResult
} catch DocumentPageReader.Failure.sameSide {}
let textOnly = try capture(printedFace: false)
guard textOnly.record == record, textOnly.portrait == nil else { throw FixtureError.unexpectedResult }
do {
    _ = try textOnly.completed(with: reverse)
    throw FixtureError.unexpectedResult
} catch DocumentPageReader.Failure.missingPortrait {}
let photoOnly = DocumentPageReader.Side(record: nil, portrait: crop, thumbnail: reverse.thumbnail)
let (splitRecord, splitCrop) = try photoOnly.completed(with: textOnly)
guard splitRecord == record, splitCrop == crop else { throw FixtureError.unexpectedResult }
print("Two-sided document capture passed, including split-side details, duplicate capture and background-face rejection.")
