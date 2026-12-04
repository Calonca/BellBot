import SwiftUI

struct PassportCheckInView: View {
    let engine: ApertusEngine
    let onConfirm: (DemoGuestBinding) -> Void

    @State private var useSampleGuest = true
    @StateObject private var session = PassportAssessmentSession()
    @State private var showingDiagnostics = false
    @Environment(\.scenePhase) private var scenePhase
    private enum FocusTarget: Hashable {
        case instructions, result
    }

    @AccessibilityFocusState private var focusedTarget: FocusTarget?
    @Environment(\.dynamicTypeSize) private var typeSize

    private var passport: DemoPassport {
        useSampleGuest ? .sampleGuest : .unmatchedGuest
    }

    private let green = Color(red: 0.13, green: 0.37, blue: 0.31)

    var body: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    Text("Guest check-in")
                        .font(.system(.largeTitle, design: .serif))
                        .accessibilityAddTraits(.isHeader)
                    if geometry.size.width >= 780 && !typeSize.isAccessibilitySize {
                        HStack(alignment: .center, spacing: 36) {
                            passportCard
                            controls
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 28) {
                            passportCard
                            controls
                        }
                    }
                }
                .padding(24)
                .frame(maxWidth: 880)
                .frame(maxWidth: .infinity, minHeight: geometry.size.height)
            }
        }
        .tint(green)
        .onChange(of: useSampleGuest) { _, _ in reset() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                showingDiagnostics = false
                reset()
            }
        }
        .onDisappear { session.reset() }
        .sheet(isPresented: $showingDiagnostics) {
            NavigationStack {
                ScrollView {
                    Text(session.diagnostics)
                        .monospacedDigit()
                        .textSelection(.enabled)
                        .accessibilityIdentifier("passportMetrics")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding()
                }
                .navigationTitle("Assessment diagnostics")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    Button("Done") { showingDiagnostics = false }
                        .accessibilityIdentifier("passportDiagnosticsDone")
                }
            }
        }
    }

    private var passportCard: some View {
        VStack(alignment: .leading, spacing: 18) {
            Image(systemName: "rectangle.on.rectangle")
                .font(.largeTitle)
                .accessibilityHidden(true)
            Text("Demo passport · Not valid for travel")
                .font(.headline)
            Divider().overlay(.white.opacity(0.5))
            Text("\(passport.givenName) \(passport.surname)")
                .font(.system(.title2, design: .serif))
            Text(passport.documentID)
                .font(.system(.body, design: .monospaced))
                .accessibilityLabel("Document number \(passport.documentID)")
        }
        .padding(24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .foregroundStyle(.white)
        .background(green, in: RoundedRectangle(cornerRadius: 18))
        .accessibilityElement(children: .combine)
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 14) {
            switch session.state {
            case .idle:
                Text("Present a demo passport")
                    .font(.title2.bold())
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityFocused($focusedTarget, equals: .instructions)
                Text("Choose a fictional passport to check against the booking on this iPad.")
                Picker("Demo passport", selection: $useSampleGuest) {
                    Text("Guest with a booking").tag(true)
                    Text("Guest without a booking").tag(false)
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("passportPicker")
                Button("Read demo passport", action: read)
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("passportRead")
            case .reading:
                ProgressView(progressText)
                    .accessibilityIdentifier("passportProgress")
                Button("Cancel check", action: reset)
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("passportCancel")
                diagnosticsButton
            case let .failed(message):
                verdictTitle("Passport check unavailable")
                Text(message)
                retryButton
                chooseAnotherButton
                diagnosticsButton
            case let .assessed(_, assessment):
                let binding = session.confirmableBinding(for: passport)
                if let binding {
                    verdictTitle("Stay found")
                    Text("Stay for \(binding.guestName) · Booking \(binding.bookingReference)")
                } else {
                    verdictTitle(DemoPassportCheckIn.match(passport) == nil ? "No matching stay" : "Check-in needs review")
                    Text("Ask the front desk to check the reservation.")
                }
                Text(modelSummary(assessment))
                    .accessibilityValue(assessment.verdict.rawValue)
                    .accessibilityIdentifier("passportModelVerdict")
                Text(assessment.question)
                if binding != nil {
                    Button("Confirm and continue") {
                        guard scenePhase == .active, UIApplication.shared.applicationState == .active,
                              let confirmed = session.confirm(passport) else { return }
                        onConfirm(confirmed)
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("passportConfirm")
                } else {
                    retryButton
                }
                chooseAnotherButton
                diagnosticsButton
            }
        }
        .controlSize(.large)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func verdictTitle(_ title: String) -> some View {
        Text(title)
            .font(.title2.bold())
            .accessibilityAddTraits(.isHeader)
            .accessibilityFocused($focusedTarget, equals: .result)
            .accessibilityIdentifier("passportVerdict")
            .onAppear { focusedTarget = .result }
    }

    private var progressText: String {
        guard let metrics = session.metrics else { return "Preparing the on-device model…" }
        switch metrics.stage {
        case .loading: return "Preparing the on-device model…"
        case .prefill: return "Reading the records · \(metrics.prefilledTokens) of \(metrics.promptTokens) tokens"
        case .generating: return "Checking the records · \(metrics.outputTokens) tokens generated"
        case .completed: return "Finishing the check…"
        }
    }

    private func modelSummary(_ assessment: CheckInAssessment) -> String {
        switch assessment.verdict {
        case .consistent:
            return "Apertus found the name and document ending consistent."
        case .needsReview, .inconsistent:
            let fields = assessment.issues.map { $0 == .nameMismatch ? "guest name" : "document ending" }
            let issue = fields.joined(separator: " and ")
            return assessment.verdict == .needsReview
                ? "Apertus flagged the \(issue) for review."
                : "Apertus found a mismatch in the \(issue)."
        }
    }

    private var retryButton: some View {
        Button("Retry check", action: read)
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("passportRetry")
    }

    private var chooseAnotherButton: some View {
        Button("Choose another passport", action: reset)
            .buttonStyle(.bordered)
            .accessibilityIdentifier("passportChooseAnother")
    }

    private var diagnosticsButton: some View {
        Button("Assessment diagnostics") { showingDiagnostics = true }
            .font(.footnote)
            .frame(minHeight: 44)
            .accessibilityIdentifier("passportDiagnostics")
    }

    private func read() {
        guard scenePhase == .active else { return }
        session.read(passport, engine: engine)
    }

    private func reset() {
        session.reset()
        focusedTarget = .instructions
    }
}
