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
            LobbyGuestExperience { GuestSessionView(bootstrapError: bootstrapError, engine: engine) }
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
    @State private var gateMode = GuestGateMode.enrolledGuest
    #if BELLBOT_TEST_GUEST
    @State private var testDirectory: URL?
    #endif

    var body: some View {
        Group {
            if let store {
                ConciergeView(store: store, engine: engine, onLock: endSession)
                    .privacySensitive()
            } else if showingSetup {
                ModelSelectionSetup(engine: engine) { showingSetup = false }
            } else {
                VStack {
                    gate
                    if gateMode == .enrolledGuest {
                        #if BELLBOT_TEST_GUEST
                        Button("Start test guest check-in") { gateMode = .testGuest }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("startTestCheckIn")
                        #endif
                        Button { showingSetup = true } label: {
                            Text("Operator setup").frame(minHeight: 44)
                        }
                        .accessibilityIdentifier("operatorSetup")
                        .padding(.bottom)
                    }
                }
            }
        }
        #if BELLBOT_TEST_GUEST
        .environment(\.localGuestServicesOnly, gateMode == .testGuest)
        .safeAreaInset(edge: .top, spacing: 0) {
            if gateMode == .testGuest {
                HStack {
                    Text("Test guest mode").font(.headline)
                        .accessibilityIdentifier("testGuestMode")
                    Spacer()
                    Button("End test session", action: endSession)
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("endTestSession")
                }
                .padding(.horizontal)
                .background(.bar)
                .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
                .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
            }
        }
        #endif
        .onDisappear { endSession() }
        .onAppear { if let bootstrapError { error = bootstrapError } }
        .tint(colorScheme == .dark ? .accentColor : Color(red: 0.13, green: 0.37, blue: 0.31))
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || (phase == .inactive && store != nil && !WayfinderVoice.requestingMicrophonePermission) { endSession() }
            if phase == .background { showingSetup = false }
        }
        .alert("BellBot", isPresented: Binding(get: { error != nil },
            set: { if !$0 { error = nil } })) {
            Button("Close") { error = nil }
        } message: { Text(error ?? "") }
    }

    private func endSession() {
        store = nil
        #if BELLBOT_TEST_GUEST
        gateMode = .enrolledGuest
        if let testDirectory {
            try? FileManager.default.removeItem(at: testDirectory)
            self.testDirectory = nil
        }
        #endif
    }

    private var gate: some View {
        let mode = gateMode
        return DepthGateView(engine: engine, mode: mode) { guest in
            guard mode == gateMode, !showingSetup, scenePhase == .active,
                  UIApplication.shared.applicationState == .active else { return }
            do {
                let directory = try reservationDirectory(for: mode)
                guard let booking = try AppGuestDirectory.load().lookup(reference: guest.bookingReference),
                      booking.binding == guest else {
                    error = "The checked-in guest does not match this reservation."
                    return
                }
                // Preserve the original demo guest's saved ledger across upgrades.
                let filename = guest == .sample ? "basel-stay.json" : booking.reference + ".json"
                store = try ReservationStore(fileURL: directory.appendingPathComponent(filename), reservation: booking)
                if UIAccessibility.isVoiceOverRunning {
                    AccessibilityNotification.Announcement("The hotel concierge is open.").post()
                }
            } catch {
                self.error = "The local reservation could not be opened. Unlock the iPad and try again."
            }
        }
        .id(mode)
    }

    private func reservationDirectory(for mode: GuestGateMode) throws -> URL {
        #if BELLBOT_TEST_GUEST
        if mode == .testGuest {
            let directory = testDirectory ?? FileManager.default.temporaryDirectory
                .appendingPathComponent("BellBot-test-" + UUID().uuidString, isDirectory: true)
            testDirectory = directory
            return directory
        }
        #endif
        let support = try FileManager.default.url(for: .applicationSupportDirectory,
            in: .userDomainMask, appropriateFor: nil, create: true)
        var directory = support.appendingPathComponent("LocalGuestDemo", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.complete])
        var properties = URLResourceValues()
        properties.isExcludedFromBackup = true
        try directory.setResourceValues(properties)
        return directory
    }
}
