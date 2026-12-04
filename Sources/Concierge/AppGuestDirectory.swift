import Foundation

enum AppGuestDirectory {
    private static let directory = Result {
        guard let url = Bundle.main.url(forResource: "GuestDirectory", withExtension: "json", subdirectory: "robot-sim") else {
            throw GuestDirectory.InvalidDirectory.invalidRecord
        }
        return try GuestDirectory(data: Data(contentsOf: url))
    }

    static func load() throws -> GuestDirectory { try directory.get() }
}
