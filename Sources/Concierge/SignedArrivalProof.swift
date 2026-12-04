import Foundation

enum SignedArrivalError: Error, Equatable {
    case invalidCredential, portraitMismatch, inconsistentDepth, depthMismatch
}

struct SignedStayEnrollment: Codable {
    let identifier: UUID
    let guest: DemoGuestBinding
    let template: DepthTemplate
    let issuerPublicKey: Data
    let expiresAt: Date
    /// Unit-length appearance embedding (BellBotFace) from the live camera at the last verified scan. It only
    /// labels faces in the lobby camera's debug view; access still requires the depth match above.
    var faceEmbedding: [Float]?

    func isCurrent(for binding: DemoGuestBinding, trustedKey: Data, now: Date) -> Bool {
        guest == binding && guest.hasValidKey && issuerPublicKey == trustedKey
            && expiresAt > now && template.isValid
    }

    func verifyReturn(samples: [DepthTemplate], guest: DemoGuestBinding,
                      trustedKey: Data, now: Date = Date()) throws {
        guard isCurrent(for: guest, trustedKey: trustedKey, now: now) else {
            throw SignedArrivalError.invalidCredential
        }
        switch DepthMatch.evaluate(samples: samples, reference: template) {
        case .matched: return
        case .retry: throw SignedArrivalError.inconsistentDepth
        case .mismatch: throw SignedArrivalError.depthMismatch
        }
    }
}

enum SignedArrivalProof {
    static func enroll(id: VerifiedHotelID, guest: DemoGuestBinding, samples: [DepthTemplate],
                       portraitMatch: Bool, trustedKey: Data, now: Date = Date()) throws -> SignedStayEnrollment {
        guard guest.hasValidKey, id.binding == guest, id.issuerPublicKey == trustedKey,
              id.expiresAt > now else { throw SignedArrivalError.invalidCredential }
        guard portraitMatch else { throw SignedArrivalError.portraitMismatch }
        guard let template = DepthTemplate(averaging: samples),
              DepthMatch.evaluate(samples: samples, reference: template) == .matched else {
            throw SignedArrivalError.inconsistentDepth
        }
        return SignedStayEnrollment(identifier: UUID(), guest: guest, template: template,
                                    issuerPublicKey: trustedKey, expiresAt: id.expiresAt)
    }

    /// A demo stay from the web UI's Operator setup: no hotel-signed ID, so no portrait match. The enrollment is
    /// stored like any other (under the installed issuer key, for 24 hours) so the returning check works unchanged.
    static func enrollDemo(guest: DemoGuestBinding, samples: [DepthTemplate], trustedKey: Data,
                           now: Date = Date()) throws -> SignedStayEnrollment {
        guard guest.hasValidKey else { throw SignedArrivalError.invalidCredential }
        guard let template = DepthTemplate(averaging: samples),
              DepthMatch.evaluate(samples: samples, reference: template) == .matched else {
            throw SignedArrivalError.inconsistentDepth
        }
        return SignedStayEnrollment(identifier: UUID(), guest: guest, template: template,
                                    issuerPublicKey: trustedKey, expiresAt: now.addingTimeInterval(24 * 60 * 60))
    }
}
