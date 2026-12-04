import LocalAuthentication
import SwiftUI
import UniformTypeIdentifiers

struct SignedIssuerSetupSection: View {
    @State private var choosingKey = false
    @State private var context: LAContext?
    @State private var status = ""

    var body: some View {
        Section("Signed demo IDs") {
            Button("Choose hotel public key from Files") { choosingKey = true }
                .disabled(context != nil)
            if FileManager.default.fileExists(atPath: DemoIDImport.staged("bellbot-demo-public.key").path) {
                Button("Use hotel key staged by USB") { authorize(DemoIDImport.staged("bellbot-demo-public.key")) }
                    .disabled(context != nil)
            }
            Text(status).font(.footnote)
        }
        .onAppear {
            status = (try? SignedStayStore.issuer()) == nil ? "Import the public.bellbotkey file from the hotel's issuer."
                : "Hotel public key installed. Replacing it invalidates existing stays."
        }
        .fileImporter(isPresented: $choosingKey, allowedContentTypes: [.data]) { selection in
            if case let .success(url) = selection { authorize(url) }
        }
        .onDisappear { context?.invalidate(); context = nil }
    }

    private func authorize(_ url: URL) {
        guard context == nil else { return }
        do {
            let key = try DemoIDImport.read(url, maximumBytes: 32)
            guard SignedHotelID.isValidIssuerPublicKey(key) else { throw SignedStayStore.Failure.invalidFile }
            let owner = LAContext()
            context = owner
            Task { @MainActor in
                defer { if context === owner { context = nil } }
                let approved = (try? await owner.evaluatePolicy(.deviceOwnerAuthentication,
                    localizedReason: "Trust this hotel issuer to sign guest portraits and stay details.")) == true
                guard context === owner else { return }
                guard approved else { status = "Device owner approval is required."; return }
                do { try SignedStayStore.provision(key); status = "Hotel public key installed." }
                catch { status = error.localizedDescription }
            }
        } catch { status = error.localizedDescription }
    }
}
