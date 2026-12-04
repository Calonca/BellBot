import CoreGraphics
import CoreVideo
import CryptoKit
import Foundation
import ImageIO

private struct CheckFailure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

@main
struct SignedArrivalChecks {
    static func main() {
        do { try run() }
        catch {
            FileHandle.standardError.write(Data("Signed arrival check failed: \(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }

    private static func run() throws {
        let paths = CommandLine.arguments.dropFirst().map { URL(fileURLWithPath: $0) }
        guard paths.count == 5 else { throw CheckFailure("Expected issuer key, credential, directory, model and fixtures.") }
        let trustedKey = try Data(contentsOf: paths[0])
        let credential = try Data(contentsOf: paths[1])
        let directory = try GuestDirectory(data: Data(contentsOf: paths[2]))
        let matcher = try PortraitFaceMatcher(modelURL: paths[3])
        let fixtures = paths[4]
        guard let guest = directory.lookup(reference: "ML-2048")?.binding else {
            throw CheckFailure("Fixture reservation missing.")
        }

        func enroll(presenter: String) throws -> SignedStayEnrollment {
            let id = try SignedHotelID.verify(credential, issuerPublicKey: trustedKey, directory: directory)
            let frame = try pixelBuffer(at: fixtures.appendingPathComponent(presenter + ".jpg"))
            let match = try matcher.compare(portraitData: id.portraitJPEG, livePixelBuffer: frame, orientation: .up,
                                            expectedRawFaceCenter: CGPoint(x: 0.5, y: 0.5))
            if presenter == "subject-b-presenter", !match.isMismatch {
                throw CheckFailure("The different presenter did not reach the good-quality rejection band.")
            }
            print("\(presenter): cosine \(String(format: "%.4f", match.cosineSimilarity)), match \(match.isMatch)")
            return try SignedArrivalProof.enroll(id: id, guest: guest, samples: depthSamples(),
                                                 portraitMatch: match.isMatch, trustedKey: trustedKey)
        }

        let firstVisit = try enroll(presenter: "subject-a-presenter")
        let id = try SignedHotelID.verify(credential, issuerPublicKey: trustedKey, directory: directory)
        let live = try pixelBuffer(at: fixtures.appendingPathComponent("subject-a-presenter.jpg"))
        let wrongDocument = try Data(contentsOf: fixtures.appendingPathComponent("subject-b-presenter.jpg"))
        let comparison = try matcher.compare(portraitData: id.portraitJPEG, livePixelBuffer: live,
                                             orientation: .up, documentPortrait: wrongDocument)
        guard comparison.isMismatch else { throw CheckFailure("The signed portrait masked a different document portrait.") }
        print("PASS — a conflicting captured portrait requires reception.")
        do {
            _ = try matcher.compare(portraitData: id.portraitJPEG, livePixelBuffer: live,
                                    orientation: .up, documentPortrait: Data([0, 1]))
            throw CheckFailure("An unreadable document portrait produced an identity score.")
        } catch let issue as PortraitFaceMatcher.Failure where issue.isQualityFailure {
            print("PASS — an unreadable portrait produced a quality retry before scoring.")
        }
        let grayBand = PortraitFaceMatcher.Result(cosineSimilarity: 0.5)
        guard !grayBand.isMatch, !grayBand.isMismatch else { throw CheckFailure("Ambiguous score produced a decision.") }
        let enrollment = try JSONDecoder().decode(SignedStayEnrollment.self, from: JSONEncoder().encode(firstVisit))
        let returningSamples = try depthSamples(scale: 1.05)
        try enrollment.verifyReturn(samples: returningSamples, guest: guest, trustedKey: trustedKey)
        print("PASS — subject A enrolled and returned to the signed stay using controlled depth samples.")

        do {
            _ = try enroll(presenter: "subject-b-presenter")
            throw CheckFailure("Subject B enrolled using subject A's signed portrait.")
        } catch SignedArrivalError.portraitMismatch {
            print("PASS — subject B presented the same signed file and was refused at enrollment.")
        }
        do {
            try enrollment.verifyReturn(samples: depthSamples(zScale: 0.4), guest: guest, trustedKey: trustedKey)
            throw CheckFailure("Different return geometry opened subject A's stay.")
        } catch SignedArrivalError.depthMismatch {
            print("PASS — different controlled return geometry was refused.")
        }
        do {
            try enrollment.verifyReturn(samples: returningSamples, guest: guest, trustedKey: trustedKey,
                                        now: enrollment.expiresAt)
            throw CheckFailure("Expired enrollment opened the stay.")
        } catch SignedArrivalError.invalidCredential {
            print("PASS — return at credential expiry was refused.")
        }
        do {
            let rotated = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
            try enrollment.verifyReturn(samples: returningSamples, guest: guest, trustedKey: rotated)
            throw CheckFailure("Enrollment from a replaced issuer opened the stay.")
        } catch SignedArrivalError.invalidCredential {
            print("PASS — return after issuer rotation was refused.")
        }
    }

    private static func pixelBuffer(at url: URL) throws -> CVPixelBuffer {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            throw CheckFailure("Could not decode \(url.lastPathComponent).")
        }
        var buffer: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, image.width, image.height, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess,
              let buffer else { throw CheckFailure("Could not allocate presenter frame.") }
        guard CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else {
            throw CheckFailure("Could not write presenter frame.")
        }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let format = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let data = CVPixelBufferGetBaseAddress(buffer),
              let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: data, width: image.width, height: image.height,
                                      bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                                      space: colorSpace, bitmapInfo: format) else {
            throw CheckFailure("Could not create presenter bitmap.")
        }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return buffer
    }

    /// Controlled sample geometry with slight frame-to-frame variation, independent of portrait identity.
    private static func depthSamples(scale: Float = 1, zScale: Float = 1) throws -> [DepthTemplate] {
        try (0..<12).map { frame in
            let points = (0..<1000).map { index -> SIMD3<Float> in
                let angle = Float(index) * 0.021
                let noise = sin(angle + Float(frame)) * 0.00005
                return SIMD3(cos(angle) * 0.08, sin(angle) * 0.11, sin(2 * angle) * 0.035 * zScale + noise) * scale
            }
            guard let sample = DepthTemplate(vertices: points) else { throw CheckFailure("Invalid test mesh.") }
            return sample
        }
    }
}
