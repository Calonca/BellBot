#if canImport(CryptoKit) && canImport(ImageIO)
import CryptoKit
import Foundation
import ImageIO

public struct VerifiedHotelID: Sendable {
    public let binding: DemoGuestBinding
    public let passport: DemoPassport
    public let portraitJPEG: Data
    public let expiresAt: Date
    public let issuerPublicKey: Data

    fileprivate init(reservation: GuestReservation, portraitJPEG: Data, expiresAt: Date, issuerPublicKey: Data) {
        let names = reservation.guestName.split(separator: " ", maxSplits: 1)
        self.binding = reservation.binding
        self.passport = DemoPassport(givenName: String(names[0]), surname: names.dropFirst().first.map(String.init) ?? "",
                                     documentID: "****" + reservation.documentEnding)
        self.portraitJPEG = portraitJPEG
        self.expiresAt = expiresAt
        self.issuerPublicKey = issuerPublicKey
    }
}

/// A versioned UTF-8 header and the exact JPEG bytes, followed by their 64-byte Ed25519 signature.
/// The local directory owns the reservation. The owner-provisioned issuer vouches for the portrait.
public enum SignedHotelID {
    public enum Rejection: Error, Equatable {
        case invalidIssuer, invalidSignature, invalidFormat, outsideValidity, unknownGuest, invalidPortrait
    }

    static let domain = "BellBot synthetic hotel ID/v1"
    static let validitySeconds = 24 * 60 * 60
    static let maximumPortraitBytes = 1_048_576
    public static let maximumFileBytes = maximumPortraitBytes + 512

    public static func isValidIssuerPublicKey(_ data: Data) -> Bool {
        data.count == 32 && data.contains(where: { $0 != 0 })
            && (try? Curve25519.Signing.PublicKey(rawRepresentation: data)) != nil
    }

    public static func verify(_ data: Data, issuerPublicKey: Data, directory: GuestDirectory,
                              now: Date = Date()) throws -> VerifiedHotelID {
        guard data.count > 64, data.count <= maximumFileBytes else { throw Rejection.invalidFormat }
        guard isValidIssuerPublicKey(issuerPublicKey),
              let issuer = try? Curve25519.Signing.PublicKey(rawRepresentation: issuerPublicKey) else {
            throw Rejection.invalidIssuer
        }
        let payload = data.dropLast(64)
        guard issuer.isValidSignature(data.suffix(64), for: payload) else { throw Rejection.invalidSignature }
        let fields = payload.split(separator: 10, maxSplits: 6, omittingEmptySubsequences: false)
        guard fields.count == 7, fields[0].elementsEqual(domain.utf8),
              fields[1].count == 7, let reference = String(data: fields[1], encoding: .utf8),
              DemoGuestBinding.validReference(reference),
              (1...128).contains(fields[2].count), let name = String(data: fields[2], encoding: .utf8),
              validName(name),
              fields[3].count == 4, let ending = String(data: fields[3], encoding: .ascii),
              let issued = epochSeconds(fields[4]), let expires = epochSeconds(fields[5]),
              expires > issued, expires - issued <= validitySeconds else { throw Rejection.invalidFormat }
        guard now.timeIntervalSince1970 >= Double(issued), now.timeIntervalSince1970 < Double(expires)
        else { throw Rejection.outsideValidity }
        guard let reservation = directory.lookup(reference: reference), reservation.guestName == name,
              reservation.documentEnding == ending else { throw Rejection.unknownGuest }

        let portrait = Data(fields[6])
        guard validPortrait(portrait) else { throw Rejection.invalidPortrait }
        return VerifiedHotelID(reservation: reservation, portraitJPEG: portrait,
                               expiresAt: Date(timeIntervalSince1970: Double(expires)), issuerPublicKey: issuerPublicKey)
    }

    private static func epochSeconds(_ data: Data) -> Int? {
        guard (1...12).contains(data.count), data.first != 48, data.allSatisfy({ (48...57).contains($0) }) else { return nil }
        return Int(String(decoding: data, as: UTF8.self))
    }

    private static func validName(_ name: String) -> Bool {
        !name.isEmpty && name.utf8.count <= 128 && name.rangeOfCharacter(from: .controlCharacters) == nil
            && name == name.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func validPortrait(_ bytes: Data) -> Bool {
        guard (4...maximumPortraitBytes).contains(bytes.count), bytes.starts(with: [0xff, 0xd8]),
              bytes.suffix(2).elementsEqual([0xff, 0xd9]),
              let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              CGImageSourceGetType(source) as String? == "public.jpeg", CGImageSourceGetCount(source) == 1,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              (1...2048).contains(width), (1...2048).contains(height),
              CGImageSourceGetStatus(source) == .statusComplete,
              CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) != nil
        else { return false }
        return CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete
    }

    #if os(macOS)
    static func issue(reservation: GuestReservation, portraitJPEG: Data, issuedAt: Date,
                      privateKey: Curve25519.Signing.PrivateKey) throws -> Data {
        guard reservation.binding.hasValidKey, validName(reservation.guestName),
              reservation.documentEnding.utf8.count == 4,
              reservation.documentEnding.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) }),
              (1...253_402_300_799).contains(issuedAt.timeIntervalSince1970) else { throw Rejection.invalidFormat }
        guard validPortrait(portraitJPEG) else { throw Rejection.invalidPortrait }
        let issued = Int(issuedAt.timeIntervalSince1970)
        var payload = Data(([domain, reservation.reference, reservation.guestName, reservation.documentEnding,
                             String(issued), String(issued + validitySeconds)].joined(separator: "\n") + "\n").utf8)
        payload.append(portraitJPEG)
        let signature = try privateKey.signature(for: payload)
        payload.append(signature)
        return payload
    }
    #endif
}
#endif
