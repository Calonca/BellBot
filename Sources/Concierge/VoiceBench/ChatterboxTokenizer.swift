import Foundation

/// Plain-Swift version of Chatterbox Multilingual's `tokenizer.json` (grapheme BPE, 2454 tokens, 265 merges):
/// added tokens such as "[en]" first, then " " → "[SPACE]", a `\w+|[^\w\s]+` split, BPE and the template
/// [EXAGGERATION, START] + text + [STOP, START_SPEECH, START_SPEECH].
/// Before that it applies the text clean-up of the reference implementation (punctuation clean-up, lowercase, NFKD),
/// which the model was trained with. `selfCheck()` compares one sentence with IDs from Hugging Face `tokenizers` 0.23.3.
struct ChatterboxTokenizer {
    private let vocab: [String: Int64]
    private let ranks: [String: Int]
    /// Added tokens matched on the raw text, longest first.
    private let rawAdded: [(content: [Unicode.Scalar], id: Int64)]
    private let spaceID: Int64
    private let unknownID: Int64

    static let exaggerationID: Int64 = 6563
    static let startTextID: Int64 = 255
    static let stopTextID: Int64 = 0
    static let startSpeechID: Int64 = 6561

    init(url: URL) throws {
        let data = try Data(contentsOf: url)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let model = root["model"] as? [String: Any],
              let vocabulary = model["vocab"] as? [String: NSNumber],
              let added = root["added_tokens"] as? [[String: Any]] else {
            throw VoiceBenchError("tokenizer.json has an unexpected layout.")
        }
        vocab = vocabulary.mapValues { $0.int64Value }
        var ranks: [String: Int] = [:]
        for (rank, merge) in ((model["merges"] as? [Any]) ?? []).enumerated() {
            // Older files store "a b", newer ones ["a", "b"].
            if let pair = merge as? String {
                ranks[pair] = rank
            } else if let pair = merge as? [String], pair.count == 2 {
                ranks[pair[0] + " " + pair[1]] = rank
            }
        }
        self.ranks = ranks
        var raw: [(content: [Unicode.Scalar], id: Int64)] = []
        var space: Int64?
        for token in added {
            guard let content = token["content"] as? String, let id = (token["id"] as? NSNumber)?.int64Value else { continue }
            if (token["normalized"] as? Bool) == true {
                if content == "[SPACE]" { space = id }
            } else {
                raw.append((Array(content.unicodeScalars), id))
            }
        }
        rawAdded = raw.sorted { $0.content.count > $1.content.count }
        guard let space, let unknown = vocab["[UNK]"] else { throw VoiceBenchError("tokenizer.json lacks [SPACE] or [UNK].") }
        spaceID = space
        unknownID = unknown
    }

    /// Token IDs for the language model, including the template tokens.
    func encode(_ text: String, language: VoiceLanguage) -> [Int64] {
        let cleaned = Self.normalizePunctuation(text).lowercased().decomposedStringWithCompatibilityMapping
        return encodePrepared("[\(language.rawValue)]" + cleaned)
    }

    /// Encodes text that is already cleaned and prefixed with its language tag.
    func encodePrepared(_ text: String) -> [Int64] {
        var ids: [Int64] = [Self.exaggerationID, Self.startTextID]
        let scalars = Array(text.unicodeScalars)
        var pending: [Unicode.Scalar] = []
        var index = 0
        while index < scalars.count {
            if let match = rawAdded.first(where: { matches($0.content, in: scalars, at: index) }) {
                ids += encodeSegment(pending)
                pending.removeAll()
                ids.append(match.id)
                index += match.content.count
            } else {
                pending.append(scalars[index])
                index += 1
            }
        }
        ids += encodeSegment(pending)
        ids += [Self.stopTextID, Self.startSpeechID, Self.startSpeechID]
        return ids
    }

    /// Returns nil when this tokenizer matches the reference IDs, otherwise a description of the mismatch.
    func selfCheck() -> String? {
        let prepared = "[de]grüezi! bevor ich einen neuen schlüssel ausgebe, muss ich kurz prüfen, wer sie sind."
            .decomposedStringWithCompatibilityMapping
        let expected: [Int64] = [6563, 255, 636, 198, 34, 762, 18, 39, 22, 3, 2, 67, 35, 57, 2, 22, 71, 2, 18, 41, 50, 2, 111,
                                 34, 50, 2, 32, 71, 25, 34, 762, 32, 66, 25, 2, 14, 142, 112, 67, 7, 2, 26, 142, 32, 2, 22, 71,
                                 2, 24, 121, 39, 2, 29, 31, 34, 762, 19, 50, 7, 2, 36, 44, 2, 212, 18, 2, 32, 168, 9, 0, 6561, 6561]
        let actual = encodePrepared(prepared)
        return actual == expected ? nil : "Tokenizer self-check failed: got \(actual.prefix(24))…"
    }

    private func matches(_ needle: [Unicode.Scalar], in haystack: [Unicode.Scalar], at index: Int) -> Bool {
        guard index + needle.count <= haystack.count else { return false }
        for offset in 0..<needle.count where haystack[index + offset] != needle[offset] { return false }
        return true
    }

    /// Text between added tokens: every space becomes [SPACE]; the parts between spaces are split into words.
    private func encodeSegment(_ scalars: [Unicode.Scalar]) -> [Int64] {
        var ids: [Int64] = []
        var part: [Unicode.Scalar] = []
        for scalar in scalars {
            if scalar == " " {
                ids += encodeWords(part)
                part.removeAll()
                ids.append(spaceID)
            } else {
                part.append(scalar)
            }
        }
        ids += encodeWords(part)
        return ids
    }

    /// The `Whitespace` pre-tokenizer, `\w+|[^\w\s]+` with Unicode classes, then BPE on each piece.
    private func encodeWords(_ scalars: [Unicode.Scalar]) -> [Int64] {
        var ids: [Int64] = []
        var word: [Unicode.Scalar] = []
        var wordIsLetters = false
        func flush() {
            if !word.isEmpty { ids += bpe(word) }
            word.removeAll()
        }
        for scalar in scalars {
            if scalar.properties.isWhitespace {
                flush()
            } else {
                let letters = Self.isWordCharacter(scalar)
                if !word.isEmpty && letters != wordIsLetters { flush() }
                wordIsLetters = letters
                word.append(scalar)
            }
        }
        flush()
        return ids
    }

    private func bpe(_ word: [Unicode.Scalar]) -> [Int64] {
        var symbols = word.map { String($0) }
        while symbols.count > 1 {
            var best: (rank: Int, index: Int)?
            for index in 0..<(symbols.count - 1) {
                if let rank = ranks[symbols[index] + " " + symbols[index + 1]], best == nil || rank < best!.rank {
                    best = (rank, index)
                }
            }
            guard let best else { break }
            symbols[best.index] += symbols[best.index + 1]
            symbols.remove(at: best.index + 1)
        }
        return symbols.map { vocab[$0] ?? unknownID }
    }

    /// Unicode `\w` as the Rust regex crate defines it: alphabetic, marks, decimal digits, connector punctuation, join controls.
    private static func isWordCharacter(_ scalar: Unicode.Scalar) -> Bool {
        let properties = scalar.properties
        if properties.isAlphabetic || properties.isJoinControl { return true }
        switch properties.generalCategory {
        case .nonspacingMark, .spacingMark, .enclosingMark, .decimalNumber, .connectorPunctuation: return true
        default: return false
        }
    }

    /// `punc_norm` from the reference implementation.
    static func normalizePunctuation(_ input: String) -> String {
        var text = input
        if let first = text.first, first.isLowercase {
            text = first.uppercased() + text.dropFirst()
        }
        text = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        let replacements: [(String, String)] = [
            ("...", ", "), ("…", ", "), (":", ","), (" - ", ", "), (";", ", "), ("—", "-"), ("–", "-"),
            (" ,", ","), ("“", "\""), ("”", "\""), ("‘", "'"), ("’", "'"),
        ]
        for (old, new) in replacements { text = text.replacingOccurrences(of: old, with: new) }
        while text.hasSuffix(" ") { text.removeLast() }
        let enders: [String] = [".", "!", "?", "-", ",", "、", "，", "。", "？", "！"]
        if !enders.contains(where: { text.hasSuffix($0) }) { text += "." }
        return text
    }
}
