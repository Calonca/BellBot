import Testing
@testable import HotelCore

@Suite struct CheckInAssessmentTests {
    @Test func bothPassportsAreComparedWithTheSameMaskedBooking() {
        for passport in [DemoPassport.sampleGuest, .unmatchedGuest] {
            let prompt = CheckInAssessment.prompt(passport: passport, booking: .sample)
            #expect(prompt.contains("Passport guest name: \(passport.givenName) \(passport.surname)"))
            #expect(prompt.contains("Booking guest name: Alex Morgan"))
            #expect(prompt.contains("Booking document ending: ****king"))
            #expect(prompt.contains("Passport document ending: ****king"))
            #expect(!prompt.contains(passport.documentID))
        }
        let shortID = DemoPassport(givenName: "Ada", surname: "Vale", documentID: "1234")
        #expect(!CheckInAssessment.prompt(passport: shortID, booking: .sample).contains("1234"))
        let otherBooking = DemoCheckInBooking(guestName: "Sam River", documentEnding: "1234")
        let otherPrompt = CheckInAssessment.prompt(passport: .sampleGuest, booking: otherBooking)
        #expect(otherPrompt.contains("Passport guest name: Alex Morgan"))
        #expect(otherPrompt.contains("Booking guest name: Sam River"))
        #expect(otherPrompt.contains("Booking document ending: ****1234"))
    }

    @Test func maskedEndingCollisionAllowsOnlyNameDiscrepancies() {
        let passport = DemoPassport.unmatchedGuest
        let grammar = CheckInAssessment.grammar(passport: passport, booking: .sample)
        #expect(!grammar.contains("docNumberMismatch"))
        #expect(grammar.contains(#"issues ::= "nameMismatch""#))
        #expect(grammar.contains(#""needsReview" | "inconsistent""#))
        #expect(DemoPassportCheckIn.match(passport) == nil)

        let differentEnding = DemoCheckInBooking(guestName: "Sam River", documentEnding: "1234")
        let otherGrammar = CheckInAssessment.grammar(passport: passport, booking: differentEnding)
        #expect(otherGrammar.contains("docNumberMismatch"))
        #expect(!otherGrammar.contains(differentEnding.documentEnding))
    }

    @Test func parsesAllThreeVerdicts() throws {
        let matching = try CheckInAssessment.parse("verdict: consistent\nissues: none\nquestion: May I confirm your arrival?")
        #expect(matching.verdict == .consistent)
        #expect(matching.issues == [])
        #expect(matching.question == "May I confirm your arrival?")
        let review = try CheckInAssessment.parse("verdict: needsReview\nissues: nameMismatch\nquestion: How is your name spelled?")
        #expect(review.verdict == .needsReview)
        #expect(review.issues == [.nameMismatch])
        let conflict = try CheckInAssessment.parse("verdict: inconsistent\nissues: docNumberMismatch, nameMismatch\nquestion: Is this your booking?")
        #expect(conflict.verdict == .inconsistent)
        #expect(conflict.issues == [.docNumberMismatch, .nameMismatch])
    }

    @Test func rejectsMalformedOrContradictoryOutput() {
        for raw in [
            "verdict: allow\nissues: none\nquestion: OK?",
            "verdict: consistent\nissues: nameMismatch\nquestion: OK?",
            "verdict: needsReview\nissues: none\nquestion: OK?",
            "verdict: inconsistent\nissues: expired\nquestion: OK?",
            "verdict: inconsistent\nissues: nameMismatch, nameMismatch\nquestion: OK?",
            "verdict: consistent\nissues: none\nquestion: ?",
            "verdict: consistent\nissues: none\nquestion: OK? Really?",
            "verdict: consistent\nissues: none\nquestion: OK?\nextra",
            "verdict: consistent\nissues: none\nquestion: " + String(repeating: "a", count: 140) + "?"
        ] {
            #expect(throws: CheckInAssessment.InvalidResponse.self) { try CheckInAssessment.parse(raw) }
        }
    }
}
