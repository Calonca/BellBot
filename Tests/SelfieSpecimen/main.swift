import Foundation
import ImageIO
import UniformTypeIdentifiers

enum Failure: Error { case invalidFixture, invalidCard }

let fixture = URL(fileURLWithPath: CommandLine.arguments[1])
guard let source = CGImageSourceCreateWithURL(fixture as CFURL, nil),
      let original = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    throw Failure.invalidFixture
}
let directory = try GuestDirectory(data: Data(contentsOf: URL(fileURLWithPath: "src/robot-sim/GuestDirectory.json")))
guard let booking = directory.lookup(reference: "ML-2048"),
      booking.matches(DemoPassport(mrz: try SpecimenPassportOCR.read(original))) else { throw Failure.invalidFixture }
let portrait = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))
let card = try SelfieSpecimen.render(portraitJPEG: portrait)
try card.write(to: URL(fileURLWithPath: CommandLine.arguments[3]), options: .atomic)
guard let jpeg = CGImageSourceCreateWithData(card as CFData, nil),
      let type = CGImageSourceGetType(jpeg), type as String == UTType.jpeg.identifier,
      let decoded = CGImageSourceCreateImageAtIndex(jpeg, 0, nil),
      decoded.width == 1017, decoded.height == 644 else { throw Failure.invalidCard }
let scanned = try SpecimenPassportOCR.read(decoded)
guard scanned.guestName == "Mira Rhein", scanned.documentEnding == "9901" else { throw Failure.invalidCard }
print("Official Alex Morgan fixture and local Mira Rhein JPEG both scanned correctly.")
