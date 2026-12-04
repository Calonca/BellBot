import SwiftUI
import UIKit

@main
struct HotelConciergeApp: App {
    private let bootstrapError = [KeeraKeyStore.bootstrapError, HotelSpeechService.bootstrapError].compactMap { $0 }.first
    private let engine = ApertusEngine()
    private static let testID = ProcessInfo.processInfo.environment["BELLBOT_LOCAL_8B_TEST_ID"].flatMap(UUID.init(uuidString:))
    @State private var showingModelTest = testID != nil

    var body: some Scene {
        WindowGroup {
            GuestSessionView(bootstrapError: bootstrapError, engine: engine)
                .task { if Self.testID == nil { _ = await OfflineDemoCheck.runIfRequested(engine: engine) } }
                .sheet(isPresented: $showingModelTest) {
                    LocalModelTestView(selection: .local(.eightB), engine: engine, receiptID: Self.testID)
                }
        }
    }
}

private struct GuestSessionView: View {
    let bootstrapError: String?
    let engine: ApertusEngine
    @State private var showingSetup = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @State private var store: ReservationStore?
    @State private var error: String?

    var body: some View {
        Group {
            if let store {
                ConciergeView(store: store, engine: engine, onLock: { self.store = nil })
                    .privacySensitive()
            } else if showingSetup {
                ModelSelectionSetup(engine: engine) { showingSetup = false }
            } else {
                VStack {
                    gate
                    Button { showingSetup = true } label: {
                        Text("Operator setup").frame(minHeight: 44)
                    }
                    .accessibilityIdentifier("operatorSetup")
                    .padding(.bottom)
                }
            }
        }
        .onAppear { if let bootstrapError { error = bootstrapError } }
        .tint(colorScheme == .dark ? .accentColor : Color(red: 0.13, green: 0.37, blue: 0.31))
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || (phase == .inactive && !WayfinderVoice.requestingMicrophonePermission) { store = nil }
            if phase == .background { showingSetup = false }
        }
        .alert("BellBot", isPresented: Binding(get: { error != nil },
            set: { if !$0 { error = nil } })) {
            Button("Close") { error = nil }
        } message: { Text(error ?? "") }
    }

    private var gate: some View {
        DepthGateView(engine: engine) { guest in
            guard !showingSetup, scenePhase == .active, UIApplication.shared.applicationState == .active else { return }
            do {
                let support = try FileManager.default.url(for: .applicationSupportDirectory,
                    in: .userDomainMask, appropriateFor: nil, create: true)
                let directory = support.appendingPathComponent("LocalGuestDemo", isDirectory: true)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                    attributes: [.protectionKey: FileProtectionType.complete])
                var localDirectory = directory
                var properties = URLResourceValues()
                properties.isExcludedFromBackup = true
                try localDirectory.setResourceValues(properties)
                let reservation = try ReservationStore(fileURL: directory.appendingPathComponent("basel-stay.json"))
                let stay = reservation.snapshot.stay
                guard guest == .sample, guest.bookingReference == stay.confirmationCode,
                      guest.guestName == stay.guestName else {
                    error = "The checked-in guest does not match this reservation."
                    return
                }
                store = reservation
                if UIAccessibility.isVoiceOverRunning {
                    AccessibilityNotification.Announcement("Guest verified. The hotel concierge is open.").post()
                }
            } catch {
                self.error = "The local reservation could not be opened. Unlock the iPad and try again."
            }
        }
    }
}
