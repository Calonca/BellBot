import Foundation
@main struct Check {
    static func main() async throws {
        let model = URL(fileURLWithPath: CommandLine.arguments[1])
        let text = try await OfflineSpeech.check(model: model)
        print("Offline speech transcript [\(text)]")
        guard text.lowercased().split(whereSeparator: { !$0.isLetter }) == OfflineSpeech.testSentence.lowercased().split(whereSeparator: { !$0.isLetter }) else { exit(2) }
    }
}
