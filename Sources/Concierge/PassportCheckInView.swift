import SwiftUI

struct PassportCheckInView: View {
    let onConfirm: (DemoGuestBinding) -> Void

    @State private var useSampleGuest = true
    @State private var hasRead = false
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
            if hasRead {
                let binding = DemoPassportCheckIn.match(passport)
                VStack(alignment: .leading, spacing: 14) {
                    Text("Passport read")
                        .font(.title2.bold())
                    if let binding {
                        Text("Stay found for \(binding.guestName).")
                        Text("Booking \(binding.bookingReference)").foregroundStyle(.primary)
                    } else {
                        Text("No stay matches this demo passport.")
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                .accessibilityFocused($focusedTarget, equals: .result)
                if let binding {
                    Button("Confirm and continue") { onConfirm(binding) }
                        .buttonStyle(.borderedProminent)
                }
                Button("Choose another passport") { hasRead = false }
                    .buttonStyle(.bordered)
            } else {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Present a demo passport")
                        .font(.title2.bold())
                    Text("Choose a fictional passport below, then tap Read demo passport to find the guest’s stay.")
                        .foregroundStyle(.primary)
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                .accessibilityFocused($focusedTarget, equals: .instructions)
                Picker("Demo passport", selection: $useSampleGuest) {
                    Text("Guest with a booking").tag(true)
                    Text("Guest without a booking").tag(false)
                }
                .pickerStyle(.menu)
                Button("Read demo passport") { hasRead = true }
                    .buttonStyle(.borderedProminent)
            }
        }
        .controlSize(.large)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: hasRead) { _, read in
            focusedTarget = read ? .result : .instructions
        }
    }
}
