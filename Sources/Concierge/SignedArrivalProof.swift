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
}
