import LocalAuthentication
import SwiftUI

struct ModelSelectionSetup: View {
    let close: () -> Void
    @State private var key = ""
    @State private var configured: Bool?
    @State private var status: String?
    @State private var confirmation = false
    @State private var authentication: LAContext?

    var body: some View {
        NavigationStack {
            Form {
                Section("Keera API key") {
                    if let configured {
                        Label(configured ? "Key saved on this iPad" : "No key configured",
                              systemImage: configured ? "key.fill" : "key")
                    }
                    SecureField("Enter a new API key", text: $key)
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                        .privacySensitive()
                    Button(configured == true ? "Replace key" : "Save key") { update(removing: false) }
                        .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if configured == true {
                        Button("Remove key", role: .destructive) { confirmation = true }
                    }
                }
                .disabled(authentication != nil)
                if let status { Text(status) }
            }
            .navigationTitle("Operator setup")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", action: close) }
            }
            .onAppear {
                do { configured = try KeeraKeyStore.isConfigured() }
                catch { status = error.localizedDescription }
            }
            .confirmationDialog("Remove the saved Keera key?", isPresented: $confirmation) {
                Button("Remove key", role: .destructive) { update(removing: true) }
            }
            .onDisappear {
                authentication?.invalidate()
                authentication = nil
                key = ""
            }
        }
    }

    private func update(removing: Bool) {
        guard authentication == nil else { return }
        let context = LAContext()
        authentication = context
        status = nil
        Task { @MainActor in
            defer { if authentication === context { authentication = nil } }
            let authorized = (try? await context.evaluatePolicy(.deviceOwnerAuthentication,
                localizedReason: "Authorize changing the Keera API key on this iPad.")) == true
            guard authentication === context else { return }
            guard authorized else { status = "Device owner verification is required to change the key."; return }
            do {
                if removing { try KeeraKeyStore.remove() }
                else { try KeeraKeyStore.save(key.trimmingCharacters(in: .whitespacesAndNewlines)) }
                configured = !removing
                key = ""
                status = removing ? "Key removed." : "Key saved."
            } catch { status = error.localizedDescription }
        }
    }
}
