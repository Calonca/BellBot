import Foundation

/// What BellBot says, cut for a voice rather than for a screen.
enum SpokenReply {
    /// Splits a reply into clauses a voice can start on: sentence ends first, then long sentences at
    /// their own punctuation. The words are unchanged and nothing is dropped.
    static func clauses(_ text: String, limit: Int = 6) -> [String] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        var sentences: [String] = []
        var current = ""
        for character in trimmed {
            current.append(character)
            if ".!?…\n".contains(character), current.trimmingCharacters(in: .whitespacesAndNewlines).count >= 12 {
                sentences.append(current)
                current = ""
            }
        }
        let tail = current.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty {
            if sentences.isEmpty { sentences = [tail] } else { sentences[sentences.count - 1] += " " + tail }
        }
        var clauses: [String] = []
        for sentence in sentences {
            let clean = sentence.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty else { continue }
            // A long sentence is cut at its own commas so the first words reach the speaker sooner.
            clauses.append(contentsOf: clean.count > 90 ? pieces(of: clean) : [clean])
        }
        guard clauses.count > limit else { return clauses }
        return Array(clauses.prefix(limit - 1)) + [clauses[(limit - 1)...].joined(separator: " ")]
    }

    private static func pieces(of sentence: String) -> [String] {
        var result: [String] = []
        var current = ""
        for character in sentence {
            current.append(character)
            if ",;:".contains(character), current.trimmingCharacters(in: .whitespacesAndNewlines).count >= 30 {
                result.append(current.trimmingCharacters(in: .whitespacesAndNewlines))
                current = ""
            }
        }
        let tail = current.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty { result.append(tail) }
        return result
    }

    /// What the robot says while a slower model thinks. Chosen by the shape of the request, never
    /// generated, so it cannot promise something the hotel cannot keep: none of these announce that
    /// anything has happened yet.
    static func holds(for request: String) -> [String] {
        let text = request.lowercased()
        if contains(text, ["ride", "taxi", "cab", "car", "chauffeur", "driver"]) {
            return ["Let me look up the ride options.", "I'm still checking the cars."]
        }
        if contains(text, ["nearby", "near me", "around here", "closest", "nearest"]) {
            return ["Let me see what's nearby.", "I'm still looking."]
        }
        if contains(text, ["directions", "route", "walk", "how do i get", "how can i get"]) {
            return ["Let me find the route.", "I'm still on it."]
        }
        if contains(text, ["stay", "reservation", "booking", "room", "checkout", "check-out"]) {
            return ["Let me open your stay details.", "One moment."]
        }
        if contains(text, ["map", "where is", "locate"]) {
            return ["Let me find that on the map.", "One moment."]
        }
        return ["Let me check that for you.", "Still checking."]
    }

    private static func contains(_ text: String, _ needles: [String]) -> Bool {
        needles.contains { text.contains($0) }
    }
}
