import ImageIO
import SwiftUI

enum SelfieDemoStay {
    static let reservation = GuestReservation(reference: "ML-9901", guestName: "Mira Rhein",
                                             documentEnding: "9901", room: "Basel demo room",
                                             nights: 1, nightlyRateCHF: 180)
}

struct SelfieSpecimenArrivalView: View {
    let engine: ApertusEngine
    let onConfirm: (Data) -> Void
    let onCancel: () -> Void

    @StateObject private var session = PassportAssessmentSession()
    @State private var photo: Data?
    @State private var card: UIImage?
    @State private var passport: DemoPassport?
    @State private var error: String?
    @State private var captureID = UUID()
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if let error {
                VStack(spacing: 18) {
                    Text(error).font(.headline)
                    Button("Take another selfie", action: retake).buttonStyle(.borderedProminent)
                    Button("Back to arrival", action: onCancel)
                }.padding()
            } else if let card, let passport, let photo {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Text("Your demo ID").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                        Image(uiImage: card).resizable().scaledToFit()
                            .accessibilityLabel("Specimen ID for Mira Rhein with your selfie")
                            .accessibilityIdentifier("generatedSelfieID")
                        switch session.state {
                        case .idle:
                            Text("Use this ID to check in as Mira Rhein for a fictional one-night stay in Basel.")
                            Button("Use this demo ID") {
                                session.read(passport, reservation: SelfieDemoStay.reservation, engine: engine)
                            }
                            .accessibilityIdentifier("useSelfieID")
                            .buttonStyle(.borderedProminent)
                        case .reading:
                            ProgressView("Checking the demo ID with local Apertus…")
                        case let .assessed(read, _):
                            if session.confirmableBinding(for: read) == SelfieDemoStay.reservation.binding {
                                Button("Continue to face check") {
                                    guard phase == .active, UIApplication.shared.applicationState == .active,
                                          session.confirm(read) == SelfieDemoStay.reservation.binding else { return }
                                    onConfirm(photo)
                                }
                                .accessibilityIdentifier("verifySelfieID")
                                .buttonStyle(.borderedProminent)
                            } else {
                                Text("The demo ID could not be matched to its sample stay.")
                            }
                        case let .failed(message):
                            Text(message)
                            Button("Retry ID check") { session.read(passport, reservation: SelfieDemoStay.reservation, engine: engine) }
                        }
                        Button("Retake selfie", action: retake)
                        Button("Cancel", action: onCancel)
                    }
                    .padding(24).frame(maxWidth: 620)
                    .frame(maxWidth: .infinity)
                }.privacySensitive()
            } else if photo != nil {
                ProgressView("Creating your demo ID…")
            } else {
                SelfieCaptureView(onCapture: { bytes in
                    if phase == .active { photo = bytes }
                }, onCancel: onCancel, onFailure: { error = $0 })
                .id(captureID)
            }
        }
        .task(id: photo != nil) {
            guard let photo else { return }
            do {
                let (data, read) = try await Task.detached(priority: .userInitiated) {
                    let jpeg = try SelfieSpecimen.render(portraitJPEG: photo)
                    guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
                          let page = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw PassportMRZ.ReadError.unreadable }
                    return (jpeg, try SpecimenPassportOCR.read(page))
                }.value
                try Task.checkCancellation()
                let parsed = DemoPassport(mrz: read)
                guard SelfieDemoStay.reservation.matches(parsed), let image = UIImage(data: data) else {
                    throw PassportMRZ.ReadError.unreadable
                }
                passport = parsed
                card = image
            } catch {
                if !Task.isCancelled { self.error = "BellBot couldn’t read the generated specimen. Please try another selfie." }
            }
        }
        .onDisappear { session.reset() }
    }

    private func retake() {
        session.reset()
        error = nil
        passport = nil
        card = nil
        photo = nil
        captureID = UUID()
    }
}
