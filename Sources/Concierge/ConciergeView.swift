import SwiftUI

private let hotelGreen = Color(red: 0.13, green: 0.37, blue: 0.31)

struct ConciergeView: View {
    let store: ReservationStore
    let onLock: () -> Void

    @State private var snapshot: ReservationSnapshot
    let engine: ApertusEngine
    @State private var message = ""
    @State private var result = ""
    @State private var selection = BellBotModel.localDefault
    /// Set only when the operator picks a model: until then the screen follows the default model
    /// declared in `DefaultModels`, so a download that finishes mid-session switches the app.
    @State private var choseModel = false
    @ObservedObject private var downloads = DefaultModelDownloads.shared
    private let catalog = BellBotCatalog.shared
    @State private var showingModelTest = false
    @State private var showingVoiceModels = false
    private var localModel: LocalApertusModel { selection.local ?? .mini }
    /// The pill names the declared model; the engine runs what is actually on disk.
    private var runnableLocalModel: LocalApertusModel { localModel.runnable }
    @State private var requestID: UUID?
    private var isThinking: Bool { requestID != nil }
    @Environment(\.localGuestServicesOnly) private var localOnly
    private var cloudModel: KeeraModel? { localOnly ? nil : selection.cloud }
    @State private var inference: Task<Void, Never>?
    @State private var destination: HotelScreen?
    @State private var showingChat = true
    @State private var checkStatus: String?
    @State private var checking = false
    private let checkID = ProcessInfo.processInfo.environment["CONCIERGE_FLOW_CHECK"].flatMap(UUID.init(uuidString:))

    init(store: ReservationStore, engine: ApertusEngine, onLock: @escaping () -> Void) {
        self.store = store
        self.engine = engine
        self.onLock = onLock
        _snapshot = State(initialValue: store.snapshot)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let checkStatus {
                    Label(checkStatus, systemImage: "checklist")
                        .font(.callout).padding(8)
                }
                if showingChat {
                    WayfinderChatView(model: cloudModel, localModel: runnableLocalModel, engine: engine, onRide: { place in
                        destination = .carEditor(place.isEmpty ? nil : place)
                    }, onStay: { destination = .stay }, onGuestServices: {
                        cancelRequest()
                        showingChat = false
                    }, onLock: onLock) {
                        modelMenu
                    }
                } else {
                    dashboard
                }
            }
            .toolbar {
                if !showingChat {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            cancelRequest()
                            showingChat = true
                        } label: { Label("Chat with BellBot", systemImage: "bubble.left.and.bubble.right") }
                    }
                    ToolbarItem(placement: .primaryAction) { modelMenu }
                    ToolbarItem(placement: .primaryAction) {
                        Button { cancelRequest(); onLock() } label: { Label("End session", systemImage: "lock") }
                    }
                }
            }
            .toolbar(showingChat ? .hidden : .visible, for: .navigationBar)
            .statusBarHidden(showingChat)
            .sheet(item: $destination, onDismiss: { snapshot = store.snapshot }) { screen in
                ReservationSheet(store: store, initial: snapshot, screen: screen) {
                    snapshot = store.snapshot
                }
            }
            .onChange(of: selection) { _, _ in cancelRequest(); result = "" }
            .onChange(of: downloads.states) { _, _ in followDefaultModel() }
            .onAppear { followDefaultModel() }
            .sheet(isPresented: $showingModelTest) {
                LocalModelTestView(selection: selection, engine: engine)
            }
            .navigationDestination(isPresented: $showingVoiceModels) { VoiceBenchView() }
            .onDisappear { cancelRequest() }
        }
        .preference(key: GuestFaceVisibleKey.self, value: showingChat)
        .task { await runDeviceCheck() }
        .environment(\.calendar, ReservationStore.calendar)
        .environment(\.timeZone, ReservationStore.calendar.timeZone)
    }

    private var modelMenu: some View {
        Menu {
            modelPicker
            if !localOnly {
                Button(catalog.refreshing ? "Refreshing Keera models…" : "Refresh Keera models") {
                    Task { await catalog.refresh() }
                }
                .disabled(catalog.refreshing || BellBotModel.forcedOffline)
                if let error = catalog.error { Text(error) }
            }
            Button("Test selected model", systemImage: "play.circle") { showingModelTest = true }
            Button("Voice models", systemImage: "waveform") { showingVoiceModels = true }
        } label: {
            HStack(spacing: 6) {
                Label(cloudModel?.label ?? localModel.shortLabel, systemImage: cloudModel == nil ? "cpu" : "cloud")
                // The 8B is on its way while this session runs on Mini: say so here, in the chat too.
                DefaultModelInlineProgress()
            }
        }
        .accessibilityLabel("Model, " + (cloudModel?.label ?? localModel.displayName))
        .disabled(checking)
    }

    private var modelPicker: some View {
        BellBotModelPicker(selection: Binding(get: { selection },
                                              set: { selection = $0; choseModel = true }))
    }

    private func followDefaultModel() {
        let next = DefaultModels.selection(following: selection, chosen: choseModel)
        guard next != selection else { return }
        selection = next
    }

    private var dashboard: some View {
        ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(snapshot.stay.hotelName).font(.system(.largeTitle, design: .serif))
                        Text("Guest concierge").foregroundStyle(.secondary)
                    }
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .top, spacing: 18) { stayCard; carCard }.frame(minWidth: 630)
                        VStack(spacing: 18) { stayCard; carCard }
                    }
                    VStack(alignment: .leading, spacing: 12) {
                        Label("Ask the concierge", systemImage: "text.bubble").font(.headline)
                        modelPicker.disabled(checking)
                        if cloudModel != nil {
                            Label("Sending shares the text you type below with Keera.", systemImage: "cloud")
                                .font(.callout)
                        }
                        TextField("For example, “I’d like to extend my stay”", text: $message, axis: .vertical)
                            .lineLimit(1...4).textFieldStyle(.roundedBorder).disabled(isThinking)
                        HStack {
                            Button(cloudModel == nil ? "Ask " + localModel.displayName : "Send to Keera", action: ask)
                                .buttonStyle(.borderedProminent)
                                .disabled(isThinking || checking || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            if isThinking {
                                ProgressView().controlSize(.small)
                                Text(cloudModel == nil ? "Reading on this iPad…" : "Waiting for Keera…").font(.caption)
                                Button("Cancel", action: cancelRequest)
                            }
                        }
                        if !result.isEmpty { Text(result).font(.callout).accessibilityIdentifier("modelStatus") }
                    }.hotelCard()
                }
                .padding(24).frame(maxWidth: 940).frame(maxWidth: .infinity)
        }
    }

    private func runDeviceCheck() async {
        guard let checkID, checkStatus == nil else { return }
        checking = true
        defer { checking = false }
        checkStatus = "Testing a sample checkout and a ride to EuroAirport Basel on this iPad…"
        let report: String
        do {
            try Task.checkCancellation()
            if let offline = await OfflineDemoCheck.runIfRequested(engine: engine) {
                report = offline.hasPrefix("PASS") ? "PASS · Guest verified. " + offline : offline
            } else {
                report = "PASS · " + (try await ApertusFlowCheck.run(engine: engine))
            }
        } catch {
            guard !Task.isCancelled else { return }
            report = "FAIL · " + error.localizedDescription
        }
        guard !Task.isCancelled else { return }
        checkStatus = report.hasPrefix("PASS") ? "Guest verified. The sample booking and car checks passed." : report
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
            Button("View booking") { cancelRequest(); destination = .stay }.buttonStyle(.bordered)
        }.hotelCard()
    }

    private var carCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Your car", systemImage: "car").foregroundStyle(hotelGreen)
            Text(snapshot.car?.destination ?? "No car booked").font(.title2)
            Text(snapshot.car.map { hotelDate($0.pickup, time: true) } ?? "Pickup from the hotel lobby")
            Button(snapshot.car == nil ? "Arrange a car" : "View car reservation") {
                cancelRequest()
                destination = snapshot.car == nil ? .carEditor(nil) : .car
            }.buttonStyle(.bordered)
        }.hotelCard()
    }

    private func cancelRequest() {
        inference?.cancel()
        inference = nil
        requestID = nil
    }

    private func ask() {
        guard !isThinking else { return }
        let request = message
        let model = cloudModel
        let selectedLocal = runnableLocalModel
        let id = UUID()
        requestID = id
        result = ""
        inference = Task { @MainActor in
            defer { if requestID == id { requestID = nil; inference = nil } }
            do {
                try Task.checkCancellation()
                let parsed: HotelAction?
                if let model {
                    parsed = try await KeeraClient().classify(request, model: model, apiKey: KeeraKeyStore.read())
                } else {
                    parsed = try await engine.classify(request, localModel: selectedLocal)
                }
                try Task.checkCancellation()
                guard let action = parsed else {
                    result = "Try asking about your checkout or a car pickup. You can also use the buttons above."
                    return
                }
                switch action {
                case .list: destination = .stay
                case .changeCheckout: destination = .checkout
                case .bookCar: destination = .carEditor(nil)
                case .showCar, .cancelCar: destination = action == .showCar ? .car : .cancelCar
                }
                message = ""
                result = ""
            } catch {
                guard !Task.isCancelled else { return }
                let source = model == nil ? selectedLocal.displayName : "Keera"
                result = "\(source) could not process that request. \(error.localizedDescription)"
            }
        }
    }
}

private enum HotelScreen: Hashable, Identifiable {
    case stay, checkout, car, carEditor(String?), cancelCar
    var id: Self { self }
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
        if case .carEditor(let suggested?) = screen {
            _dropoff = State(initialValue: suggested)
        } else {
            _dropoff = State(initialValue: initial.car?.destination ?? "")
        }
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
                                if screen == .car { Button("Edit pickup") { screen = .carEditor(nil) } }
                                Button("Review cancellation", role: .destructive) {
                                    prepare { try store.proposeCarCancellation() }
                                }
                            } else {
                                Text("You have no car booked.")
                                Button("Arrange a car") { screen = .carEditor(nil) }
                            }
                        }
                    case .carEditor:
                        Section("Hotel car") {
                            LabeledContent("Pickup location", value: "\(snapshot.stay.hotelName), \(BaselWalkingGuide.originName)")
                            TextField("Destination", text: $dropoff, prompt: Text("e.g. EuroAirport Basel"))
                            DatePicker("Pickup in Basel", selection: $pickup)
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
