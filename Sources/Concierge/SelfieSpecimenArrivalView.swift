import SwiftUI

enum SelfieDemoStay {
    static let reservation = GuestReservation(reference: "ML-9901", guestName: SelfieSpecimen.passport.guestName,
                                             documentEnding: String(SelfieSpecimen.passport.documentID.suffix(4)), room: "Basel demo room",
                                             nights: 1, nightlyRateCHF: 180)
}

struct SelfieSpecimenArrivalView: View {
    let engine: ApertusEngine
    let onConfirm: (Data) -> Void
    let onCancel: () -> Void

    @StateObject private var session = PassportAssessmentSession()
    @State private var specimen: (photo: Data, card: UIImage)?
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            if let error {
                VStack(spacing: 18) {
                    Text(error).font(.headline)
                    Button("Take another selfie", action: retake).buttonStyle(.borderedProminent)
                    Button("Back to arrival", action: onCancel)
                }.padding()
            } else if let specimen {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Text("Your demo ID").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                        Image(uiImage: specimen.card).resizable().scaledToFit()
                            .accessibilityLabel("Specimen ID for Mira Rhein with your selfie")
                            .accessibilityIdentifier("generatedSelfieID")
                        switch session.state {
                        case .idle:
                            Text("Use this ID to check in as Mira Rhein for a fictional one-night stay in Basel.")
                            Button("Use this demo ID") {
                                session.read(SelfieSpecimen.passport, reservation: SelfieDemoStay.reservation, engine: engine)
                            }
                            .accessibilityIdentifier("useSelfieID")
                            .buttonStyle(.borderedProminent)
                        case .reading:
                            ProgressView("Checking the demo ID with local Apertus…")
                        case let .assessed(read, _):
                            if session.confirmableBinding(for: read) == SelfieDemoStay.reservation.binding {
                                Button("Continue to face check") {
                                    guard UIApplication.shared.applicationState == .active,
                                          session.confirm(read) == SelfieDemoStay.reservation.binding else { return }
                                    onConfirm(specimen.photo)
                                }
                                .accessibilityIdentifier("verifySelfieID")
                                .buttonStyle(.borderedProminent)
                            } else {
                                Text("The demo ID could not be matched to its sample stay.")
                            }
                        case let .failed(message):
                            Text(message)
                            Button("Retry ID check") { session.read(SelfieSpecimen.passport, reservation: SelfieDemoStay.reservation, engine: engine) }
                        }
                        Button("Retake selfie", action: retake)
                        Button("Cancel", action: onCancel)
                    }
                    .padding(24).frame(maxWidth: 620)
                    .frame(maxWidth: .infinity)
                }.privacySensitive()
            } else {
                SelfieCaptureView(onCapture: { photo, card in
                    guard UIApplication.shared.applicationState == .active else {
                        error = "Selfie capture was interrupted. Please take another selfie."
                        return
                    }
                    specimen = (photo, card)
                }, onCancel: onCancel, onFailure: { error = $0 })
            }
        }
        .onDisappear { session.reset() }
    }

    private func retake() {
        session.reset()
        error = nil
        specimen = nil
    }
}
