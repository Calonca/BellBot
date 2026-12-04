import SwiftUI
import UIKit

@main
struct HotelConciergeApp: App {
    var body: some Scene {
        WindowGroup { GuestSessionView() }
    }
}

private struct GuestSessionView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var store: ReservationStore?
    @State private var error: String?

    var body: some View {
        Group {
            if let store {
                ConciergeView(store: store, onLock: { self.store = nil })
                    .privacySensitive()
            } else {
                DepthGateView {
                    guard scenePhase == .active, UIApplication.shared.applicationState == .active else { return }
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
                        store = try ReservationStore(fileURL: directory.appendingPathComponent("stay.json"))
                    } catch {
                        self.error = "The local reservation could not be opened. Unlock the iPad and try again."
                    }
                }
            }
        }
        .tint(Color(red: 0.13, green: 0.37, blue: 0.31))
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { store = nil }
        }
        .alert("Guest session unavailable", isPresented: Binding(get: { error != nil },
            set: { if !$0 { error = nil } })) {
            Button("Close") { error = nil }
        } message: { Text(error ?? "") }
    }
}
