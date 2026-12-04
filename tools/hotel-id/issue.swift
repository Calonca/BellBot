import CryptoKit
import Darwin
import Foundation
import ImageIO

@main
struct HotelIDIssuer {
    struct Failure: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    static let usage = """
    usage: issuer.sh init <new-issuer-directory>
           issuer.sh issue <issuer-directory> <booking-reference> <portrait-image> <new-output.bellbotid>
           issuer.sh verify <public.bellbotkey> <credential.bellbotid>
    """

    static func main() {
        umask(0o077)
        do { try run(Array(CommandLine.arguments.dropFirst())) }
        catch {
            let message = (error as? LocalizedError)?.errorDescription ?? String(describing: error)
            FileHandle.standardError.write(Data("Issuer: \(message)\n".utf8))
            exit(1)
        }
    }

    static func run(_ arguments: [String]) throws {
        guard arguments.count >= 2 else { throw Failure(usage) }
        switch (arguments[1], arguments.count) {
        case ("init", 3):
            let folder = URL(fileURLWithPath: arguments[2], isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false,
                                                    attributes: [.posixPermissions: 0o700])
            let key = Curve25519.Signing.PrivateKey()
            try key.rawRepresentation.write(to: folder.appendingPathComponent("issuer.private"), options: .withoutOverwriting)
            try key.publicKey.rawRepresentation.write(to: folder.appendingPathComponent("public.bellbotkey"), options: .withoutOverwriting)
            print("Created issuer. Provision public.bellbotkey on the kiosk using owner setup. Keep issuer.private on this Mac.")
        case ("issue", 6):
            let directory = try loadDirectory(arguments[0])
            guard let reservation = directory.lookup(reference: arguments[3]) else { throw Failure("Unknown booking reference.") }
            let folder = URL(fileURLWithPath: arguments[2], isDirectory: true)
            let key = try Curve25519.Signing.PrivateKey(rawRepresentation: read(folder.appendingPathComponent("issuer.private"), limit: 32))
            let pinned = try read(folder.appendingPathComponent("public.bellbotkey"), limit: 32)
            guard key.publicKey.rawRepresentation == pinned else { throw Failure("Issuer key files do not match.") }
            let portrait = try portraitJPEG(URL(fileURLWithPath: arguments[4]))
            let now = Date()
            let credential = try SignedHotelID.issue(reservation: reservation, portraitJPEG: portrait, issuedAt: now,
                                                    privateKey: key)
            _ = try SignedHotelID.verify(credential, issuerPublicKey: pinned, directory: directory, now: now)
            try credential.write(to: URL(fileURLWithPath: arguments[5]), options: .withoutOverwriting)
            print("Issued synthetic hotel ID for \(reservation.reference), valid for 24 hours.")
        case ("verify", 4):
            let key = try read(URL(fileURLWithPath: arguments[2]), limit: 32)
            let credential = try read(URL(fileURLWithPath: arguments[3]), limit: SignedHotelID.maximumFileBytes)
            let verified = try SignedHotelID.verify(credential, issuerPublicKey: key, directory: loadDirectory(arguments[0]))
            print("Verified synthetic hotel ID for \(verified.binding.bookingReference) until \(verified.expiresAt.ISO8601Format()).")
        default: throw Failure(usage)
        }
    }

    static func loadDirectory(_ path: String) throws -> GuestDirectory {
        try GuestDirectory(data: Data(contentsOf: URL(fileURLWithPath: path)))
    }

    static func read(_ url: URL, limit: Int) throws -> Data {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        guard let data = try file.read(upToCount: limit + 1), !data.isEmpty, data.count <= limit else {
            throw Failure("Input is empty or exceeds the size limit.")
        }
        return data
    }

    static func portraitJPEG(_ url: URL) throws -> Data {
        let input = try read(url, limit: 32 * 1024 * 1024)
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                       kCGImageSourceCreateThumbnailWithTransform: true,
                                       kCGImageSourceThumbnailMaxPixelSize: 1024]
        guard let source = CGImageSourceCreateWithData(input as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw Failure("Could not decode portrait. Choose a still portrait image.")
        }
        let result = NSMutableData()
        guard let target = CGImageDestinationCreateWithData(result, "public.jpeg" as CFString, 1, nil) else {
            throw Failure("Could not create the portrait JPEG.")
        }
        CGImageDestinationAddImage(target, image, [kCGImageDestinationLossyCompressionQuality: 0.84] as CFDictionary)
        guard CGImageDestinationFinalize(target) else { throw Failure("Could not encode the portrait JPEG.") }
        return result as Data
    }
}
