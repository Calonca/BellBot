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

func capture(printedFace: Bool) throws -> DocumentPageReader.PhotoSide {
    let ctx = CGContext(data: nil, width: 1650, height: 940, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    ctx.setFillColor(gray: 0.12, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: 1650, height: 940))
    ctx.draw(face, in: CGRect(x: 0, y: 280, width: 250, height: 250))
    let page = CGRect(x: 315, y: 148, width: 1017, height: 644)
    ctx.draw(specimen, in: page)
    if printedFace { ctx.draw(face, in: CGRect(x: 340, y: 315, width: 322, height: 322)) }
    let encoded = NSMutableData()
    let output = CGImageDestinationCreateWithData(encoded, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(output, ctx.makeImage()!, nil)
    guard CGImageDestinationFinalize(output) else { throw FixtureError.unexpectedResult }
    return try DocumentPageReader.read(encoded as Data)
}

let front = try capture(printedFace: true)
guard front.record.guestName == "Alex Morgan", !front.portrait.isEmpty else { throw FixtureError.unexpectedResult }
do {
    _ = try capture(printedFace: false)
    throw FixtureError.unexpectedResult
} catch DocumentPageReader.Failure.missingPortrait {}
print("Photo-side capture read the specimen and isolated its printed portrait.")
