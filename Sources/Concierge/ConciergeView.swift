import SwiftUI

private let hotelGreen = Color(red: 0.13, green: 0.37, blue: 0.31)

struct ConciergeView: View {
    let store: ReservationStore
    let onLock: () -> Void

    @State private var snapshot: ReservationSnapshot
    @State private var engine = ApertusEngine()
    @State private var message = ""
    @State private var result = ""
    @State private var isThinking = false
    @State private var inference: Task<Void, Never>?
    @State private var destination: HotelScreen?
    @State private var checkStatus: String?
    @State private var checking = false
    private let checkID = ProcessInfo.processInfo.environment["CONCIERGE_FLOW_CHECK"].flatMap(UUID.init(uuidString:))

    init(store: ReservationStore, onLock: @escaping () -> Void) {
        self.store = store
        self.onLock = onLock
        _snapshot = State(initialValue: store.snapshot)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(snapshot.stay.hotelName).font(.system(.largeTitle, design: .serif))
                        Text("Guest concierge · Local demo").foregroundStyle(.secondary)
                    }
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .top, spacing: 18) { stayCard; carCard }.frame(minWidth: 630)
                        VStack(spacing: 18) { stayCard; carCard }
                    }
                    if let checkStatus {
                        Label(checkStatus, systemImage: "checklist").font(.callout).hotelCard()
                    }
                    VStack(alignment: .leading, spacing: 12) {
                        Label("Ask the concierge", systemImage: "text.bubble").font(.headline)
                        TextField("For example, “I’d like to extend my stay”", text: $message, axis: .vertical)
                            .lineLimit(1...4).textFieldStyle(.roundedBorder).disabled(isThinking)
                        HStack {
                            Button("Ask Apertus", action: ask)
                                .buttonStyle(.borderedProminent)
                                .disabled(isThinking || checking || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            if isThinking {
                                ProgressView().controlSize(.small)
                                Text("Reading your request on this iPad…").font(.caption)
                            }
                        }
                        if !result.isEmpty { Text(result).font(.callout).accessibilityIdentifier("modelStatus") }
                    }.hotelCard()
                }
                .padding(24).frame(maxWidth: 940).frame(maxWidth: .infinity)
            }
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button { inference?.cancel(); onLock() } label: { Label("End session", systemImage: "lock") }
                }
            }
            .sheet(item: $destination, onDismiss: { snapshot = store.snapshot }) { screen in
                ReservationSheet(store: store, initial: snapshot, screen: screen) {
                    snapshot = store.snapshot
                }
            }
            .onDisappear { inference?.cancel() }
        }
        .task { await runDeviceCheck() }
        .environment(\.calendar, ReservationStore.calendar)
        .environment(\.timeZone, ReservationStore.calendar.timeZone)
    }

    private func runDeviceCheck() async {
        guard let checkID, checkStatus == nil else { return }
        checking = true
        defer { checking = false }
        checkStatus = "Testing a sample checkout and airport pickup on this iPad…"
        let report: String
        do {
            try Task.checkCancellation()
            let details = try await ApertusFlowCheck.run(engine: engine)
            report = "PASS · " + details
        } catch {
            guard !Task.isCancelled else { return }
            report = "FAIL · " + error.localizedDescription
        }
        guard !Task.isCancelled else { return }
        checkStatus = report
        do {
            let documents = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask,
                                                         appropriateFor: nil, create: true)
            try Data(report.utf8).write(to: documents.appendingPathComponent("check-\(checkID.uuidString).txt"), options: .atomic)
        } catch {
            checkStatus = report + " · Could not save the test receipt."
        }
    }

    private var stayCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Your stay", systemImage: "bed.double").foregroundStyle(hotelGreen)
            Text(snapshot.stay.roomName).font(.title2)
            Text("Checkout \(hotelDate(snapshot.stay.checkOut))")
            Button("View booking") { destination = .stay }.buttonStyle(.bordered)
        }.hotelCard()
    }

    private var carCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Your car", systemImage: "car").foregroundStyle(hotelGreen)
            Text(snapshot.car?.destination ?? "No car booked").font(.title2)
            Text(snapshot.car.map { hotelDate($0.pickup, time: true) } ?? "Pickup from the hotel lobby")
            Button(snapshot.car == nil ? "Arrange a car" : "View car reservation") {
                destination = snapshot.car == nil ? .carEditor : .car
            }.buttonStyle(.bordered)
        }.hotelCard()
    }

    private func ask() {
        guard !isThinking else { return }
        let prompt = ActionClassifier.prompt(for: message)
        isThinking = true
        result = ""
        inference = Task { @MainActor in
            defer { isThinking = false }
            do {
                let output = try await engine.reply(to: prompt)
                try Task.checkCancellation()
                guard let action = ActionClassifier.parse(output) else {
                    result = "Try asking about your checkout or a car pickup. You can also use the buttons above."
                    return
                }
                switch action {
                case .list: destination = .stay
                case .changeCheckout: destination = .checkout
                case .bookCar: destination = .carEditor
                case .showCar, .cancelCar: destination = action == .showCar ? .car : .cancelCar
                }
                message = ""
                result = ""
            } catch {
                guard !Task.isCancelled else { return }
                result = "Apertus could not process that request. \(error.localizedDescription)"
            }
        }
    }
}

private enum HotelScreen: String, Identifiable {
    case stay, checkout, car, carEditor, cancelCar
    var id: String { rawValue }
}

private struct ReservationSheet: View {
    let store: ReservationStore
    let onChange: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var snapshot: ReservationSnapshot
    @State private var screen: HotelScreen
    @State private var checkout: Date
    @State private var pickup: Date
    @State private var dropoff: String
    @State private var proposal: ReservationProposal?
    @State private var error: String?
    @State private var receipt: String?

    init(store: ReservationStore, initial: ReservationSnapshot, screen: HotelScreen, onChange: @escaping () -> Void) {
        self.store = store
        self.onChange = onChange
        _snapshot = State(initialValue: initial)
        _screen = State(initialValue: screen)
        _checkout = State(initialValue: ReservationStore.calendar.date(byAdding: .day, value: 1, to: initial.stay.checkOut) ?? initial.stay.checkOut)
        _pickup = State(initialValue: initial.car?.pickup ?? Date.now.addingTimeInterval(3600))
        _dropoff = State(initialValue: initial.car?.destination ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                if let receipt {
                    Section {
                        Label("Saved on this iPad", systemImage: "checkmark.circle.fill").foregroundStyle(hotelGreen)
                        Text(receipt)
                    }
                } else if let proposal {
                    Section("Review your change") {
                        Text(proposal.title).font(.headline)
                        Text(proposal.detail)
                        Text("Demo reservation. No payment or dispatch.").font(.footnote).foregroundStyle(.secondary)
                        Button("Confirm change") {
                            do {
                                snapshot = try store.confirm(proposal)
                                self.proposal = nil
                                receipt = proposal.detail
                                error = nil
                                onChange()
                            } catch { handle(error); self.proposal = nil }
                        }.buttonStyle(.borderedProminent)
                        Button("Go back") { self.proposal = nil; error = nil }
                    }
                } else {
                    switch screen {
                    case .stay:
                        Section("Your booking") {
                            LabeledContent("Guest", value: snapshot.stay.guestName)
                            LabeledContent("Reservation", value: snapshot.stay.confirmationCode)
                            LabeledContent("Room", value: snapshot.stay.roomName)
                            LabeledContent("Check-in", value: hotelDate(snapshot.stay.checkIn))
                            LabeledContent("Checkout", value: hotelDate(snapshot.stay.checkOut))
                            LabeledContent("Nightly rate", value: "CHF \(snapshot.stay.nightlyRateCHF)")
                            Button("Change checkout") { screen = .checkout }
                        }
                    case .checkout:
                        Section("Change checkout") {
                            DatePicker("New checkout", selection: $checkout, displayedComponents: .date)
                            Button("Review checkout change") { prepare { try store.proposeCheckout(checkout) } }
                        }
                    case .car, .cancelCar:
                        Section("Car reservation") {
                            if let car = snapshot.car {
                                LabeledContent("Destination", value: car.destination)
                                LabeledContent("Pickup", value: hotelDate(car.pickup, time: true))
                                LabeledContent("Fare", value: "CHF \(car.fareCHF)")
                                if screen == .car { Button("Edit pickup") { screen = .carEditor } }
                                Button("Review cancellation", role: .destructive) {
                                    prepare { try store.proposeCarCancellation() }
                                }
                            } else {
                                Text("You have no car booked.")
                                Button("Arrange a car") { screen = .carEditor }
                            }
                        }
                    case .carEditor:
                        Section("Hotel car") {
                            LabeledContent("Pickup location", value: snapshot.stay.hotelName)
                            TextField("Destination", text: $dropoff)
                            DatePicker("Pickup in Zurich", selection: $pickup)
                            Button("Review car reservation") {
                                prepare { try store.proposeCar(pickup: pickup, destination: dropoff) }
                            }
                        }
                    }
                }
                if let error { Section { Text(error).foregroundStyle(.red) } }
            }
            .navigationTitle("Guest services")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(receipt == nil ? "Close" : "Done") { dismiss() }
                }
            }
        }
    }

    private func prepare(_ operation: () throws -> ReservationProposal) {
        do { proposal = try operation(); error = nil } catch { handle(error) }
    }

    private func handle(_ failure: Error) {
        snapshot = store.snapshot
        onChange()
        error = failure.localizedDescription
    }
}

private func hotelDate(_ date: Date, time: Bool = false) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_CH")
    formatter.timeZone = ReservationStore.calendar.timeZone
    formatter.dateStyle = .medium
    formatter.timeStyle = time ? .short : .none
    return formatter.string(from: date)
}

private extension View {
    func hotelCard() -> some View {
        frame(maxWidth: .infinity, alignment: .leading).padding(20)
            .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 16))
    }
}
