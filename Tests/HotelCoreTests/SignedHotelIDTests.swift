#if os(macOS) && canImport(CryptoKit) && canImport(ImageIO)
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import Testing
@testable import HotelCore

@Suite struct SignedHotelIDTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func directory() throws -> GuestDirectory {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
        return try GuestDirectory(data: Data(contentsOf: root.appendingPathComponent("src/robot-sim/GuestDirectory.json")))
    }

    // Generated color swatches exercise the image pipeline without storing anyone's portrait.
    private func jpeg(gray: CGFloat) throws -> Data {
        let context = try #require(CGContext(data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 32,
                                             space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0))
        context.setFillColor(gray: gray, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 32, height: 32))
        let image = try #require(context.makeImage())
        let bytes = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(bytes, "public.jpeg" as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, nil)
        try #require(CGImageDestinationFinalize(destination))
        return bytes as Data
    }

    @Test func verifiedCredentialReturnsExactPortraitAndGuest() throws {
        let directory = try directory()
        let reservation = try #require(directory.lookup(reference: "ML-3176"))
        let portrait = try jpeg(gray: 0.25)
        let key = Curve25519.Signing.PrivateKey()
        let file = try SignedHotelID.issue(reservation: reservation, portraitJPEG: portrait, issuedAt: now, privateKey: key)
        let verified = try SignedHotelID.verify(file, issuerPublicKey: key.publicKey.rawRepresentation, directory: directory, now: now)
        #expect(verified.binding == reservation.binding)
        #expect(verified.passport.guestName == reservation.guestName)
        #expect(verified.passport.documentEnding == reservation.documentEnding)
        #expect(verified.portraitJPEG == portrait)
        #expect(verified.issuerPublicKey == key.publicKey.rawRepresentation)
        #expect(verified.expiresAt == now.addingTimeInterval(86400))
    }

    @Test func substitutedPortraitSignatureAndIssuerAreRejected() throws {
        let directory = try directory()
        let reservation = try #require(directory.lookup(reference: "ML-2048"))
        let portrait = try jpeg(gray: 0.25)
        let key = Curve25519.Signing.PrivateKey()
        let file = try SignedHotelID.issue(reservation: reservation, portraitJPEG: portrait, issuedAt: now, privateKey: key)
        let changedPortrait = file.dropLast(64 + portrait.count) + (try jpeg(gray: 0.75)) + file.suffix(64)
        var changedSignature = file
        changedSignature[changedSignature.endIndex - 1] ^= 1
        for changed in [changedPortrait, changedSignature] {
            #expect(throws: SignedHotelID.Rejection.invalidSignature) {
                try SignedHotelID.verify(changed, issuerPublicKey: key.publicKey.rawRepresentation, directory: directory, now: now)
            }
        }
        #expect(throws: SignedHotelID.Rejection.invalidSignature) {
            try SignedHotelID.verify(file, issuerPublicKey: Curve25519.Signing.PrivateKey().publicKey.rawRepresentation,
                                     directory: directory, now: now)
        }
    }

    @Test func futureExpiredAndWrongSubjectsAreRejected() throws {
        let directory = try directory()
        let reservation = try #require(directory.lookup(reference: "ML-2048"))
        let portrait = try jpeg(gray: 0)
        let key = Curve25519.Signing.PrivateKey()
        let file = try SignedHotelID.issue(reservation: reservation, portraitJPEG: portrait, issuedAt: now, privateKey: key)
        for instant in [now.addingTimeInterval(-1), now.addingTimeInterval(86400)] {
            #expect(throws: SignedHotelID.Rejection.outsideValidity) {
                try SignedHotelID.verify(file, issuerPublicKey: key.publicKey.rawRepresentation, directory: directory, now: instant)
            }
        }
        for (reference, name, ending) in [("ML-2048", "Noa Keller", "2048"), ("ML-2048", "Alex Morgan", "7316"),
                                          ("ML-9999", "Alex Morgan", "2048")] {
            let wrong = GuestReservation(reference: reference, guestName: name, documentEnding: ending,
                                         room: "", nights: 1, nightlyRateCHF: 1)
            let other = try SignedHotelID.issue(reservation: wrong, portraitJPEG: portrait, issuedAt: now, privateKey: key)
            #expect(throws: SignedHotelID.Rejection.unknownGuest) {
                try SignedHotelID.verify(other, issuerPublicKey: key.publicKey.rawRepresentation, directory: directory, now: now)
            }
        }
    }

    @Test func malformedAndOversizedCredentialsFailClosed() throws {
        let directory = try directory()
        let key = Curve25519.Signing.PrivateKey()
        let text = Data("BellBot synthetic hotel ID/v2\n".utf8)
        let wrongSchema = text + (try key.signature(for: text))
        for data in [wrongSchema, Data(), Data(repeating: 0, count: SignedHotelID.maximumFileBytes + 1)] {
            #expect(throws: SignedHotelID.Rejection.invalidFormat) {
                try SignedHotelID.verify(data, issuerPublicKey: key.publicKey.rawRepresentation, directory: directory, now: now)
            }
        }
        let reservation = try #require(directory.lookup(reference: "ML-2048"))
        #expect(throws: SignedHotelID.Rejection.invalidPortrait) {
            try SignedHotelID.issue(reservation: reservation, portraitJPEG: Data([0xff, 0xd8, 0xff, 0xd9]),
                                    issuedAt: now, privateKey: key)
        }
    }
}
#endif
