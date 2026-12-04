import Foundation
import ImageIO

enum ScannerTestError: Error {
    case unreadableFixture, missingBooking, unexpectedResult(String)
}

let input = URL(fileURLWithPath: CommandLine.arguments[1])
guard let source = CGImageSourceCreateWithURL(input as CFURL, nil),
      let pixels = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    throw ScannerTestError.unreadableFixture
}
let record = try SpecimenPassportOCR.read(pixels)
let passport = DemoPassport(mrz: record)
let directoryURL = URL(fileURLWithPath: "src/robot-sim/GuestDirectory.json")
let directory = try GuestDirectory(data: Data(contentsOf: directoryURL))
guard directory.uniqueReservation(matching: passport)?.reference == "ML-2048" else {
    throw ScannerTestError.unexpectedResult("Scan without a booking number")
}
for (reference, expectedMatch) in [("ML-2048", true), ("ML-3176", false)] {
    guard let booking = directory.lookup(reference: reference) else {
        throw ScannerTestError.missingBooking
    }
    guard booking.matches(passport) == expectedMatch else {
        throw ScannerTestError.unexpectedResult(reference)
    }
    print("\(reference) · \(expectedMatch ? "matched" : "rejected")")
}
