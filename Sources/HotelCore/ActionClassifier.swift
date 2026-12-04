import Foundation

public enum HotelAction: String, CaseIterable, Sendable {
    case list, changeCheckout, bookCar, showCar, cancelCar
}

public enum ActionClassifier {
    public struct Request {
        public let prompt: String
        public let grammar: String
        private let phrases: [String: HotelAction]

        fileprivate init(prompt: String, choices: [(String, HotelAction)]) {
            self.prompt = prompt
            let prefix = "The guest wants to "
            phrases = Dictionary(uniqueKeysWithValues: choices.map { (prefix + $0.0, $0.1) })
            let alternatives = (["ask about something else"] + choices.map(\.0))
                .map { "\"\($0)\"" }.joined(separator: " | ")
            // Only fixed application strings enter the llama.cpp GBNF grammar.
            grammar = "root ::= \"\(prefix)\" (\(alternatives))"
        }

        public func action(for modelSummary: String) -> HotelAction? {
            phrases[modelSummary.trimmingCharacters(in: .whitespacesAndNewlines)]
        }
    }

    private static let car: [(String, HotelAction)] = [
        ("book a car", .bookCar), ("reserve a ride", .bookCar),
        ("get a ride", .bookCar), ("arrange transportation", .bookCar),
        ("change the pickup or destination", .bookCar),
        ("cancel their car reservation", .cancelCar), ("see their existing car booking", .showCar),
        ("know what car they have booked", .showCar), ("know when their driver will arrive", .showCar)
    ]
    private static let stay: [(String, HotelAction)] = [
        ("see their hotel reservation", .list), ("check their booking details", .list),
        ("extend their stay", .changeCheckout), ("change their checkout date", .changeCheckout),
        ("shorten their stay", .changeCheckout), ("move their departure date", .changeCheckout)
    ]

    public static func request(for message: String) -> Request? {
        guard message.count <= 1200 else { return nil }
        let words = Set(message.lowercased().split { !$0.isLetter }.map(String.init))
        let ambiguous = ["and", "or", "also", "then", "but", "not", "never", "don", "dont", "no", "without", "if"]
        guard words.isDisjoint(with: ambiguous) else { return nil }
        let transport = !words.isDisjoint(with: ["car", "taxi", "cab", "ride", "driver", "transfer", "chauffeur", "shuttle", "pickup", "transport"])
        let lodging = !words.isDisjoint(with: ["stay", "room", "night", "nights", "departure", "checkout"])
        guard !(transport && lodging) else { return nil }
        if transport { return Request(prompt: prompt(for: message), choices: car) }
        let booking = !words.isDisjoint(with: ["hotel", "reservation", "booking"])
        guard lodging || booking, words.isDisjoint(with: ["cancel", "delete"]) else { return nil }
        return Request(prompt: prompt(for: message), choices: stay)
    }

    private static func prompt(for guestMessage: String) -> String {
        let data = try? JSONEncoder().encode(guestMessage)
        let quoted = data.flatMap { String(data: $0, encoding: .utf8) } ?? "\"\""
        return "Please summarize this guest's goal in one short sentence.\nGuest: \(quoted)\n"
    }

}
