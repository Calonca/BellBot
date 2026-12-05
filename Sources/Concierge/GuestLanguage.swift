import Foundation

/// Parakeet does not report the language it heard, so it is read from the words: function words and letters
/// of the hotel's four languages. A port of `guess_lang` in `src/web-twin/server.py`; keep the two in step.
enum GuestLanguage {
    private static let wordLists: [(VoiceLanguage, String)] = [
        (.en, "the a an is are was what where when how can could i you my me your it to of in on at for and "
            + "do does there this that please thanks thank yes hello hi get have has room"),
        (.de, "der die das ist sind ich du sie wir mein meine wo wie was wann kann können gibt es ein eine "
            + "einen und nicht zum zur mit nach bitte danke ja nein hallo im auf für bis haben habe"),
        (.fr, "le la les est sont je tu vous nous mon ma mes où comment quand quel quelle puis-je pouvez "
            + "il y a un une des et pas au aux du pour avec merci oui bonjour est-ce que qu'il c'est "
            + "je voudrais ici aussi ce cette j' qu' n' s'"),
        (.it, "il lo la gli le è sono io tu lei noi mio mia dove come quando quale posso può c'è un una "
            + "uno e non al alla allo del della per con grazie sì ciao buongiorno che mi ci i ora devo dopo qui "
            + "anche questo questa vorrei dov' com' quant' nell' dell' all' sull'"),
    ]
    private static let words: [(VoiceLanguage, Set<String>)] = wordLists.map { language, list in
        (language, Set(list.split(separator: " ").map(String.init)))
    }

    /// Each one counts twice per occurrence.
    private static let letters: [VoiceLanguage: String] = [.de: "äöüß", .fr: "çêâîôûëœ", .it: "ìò"]

    private static let pattern = try! NSRegularExpression(pattern: "[a-zà-ÿœ]+(?:'[a-zà-ÿ]*)?|[a-zà-ÿ]+-[a-zà-ÿ]+")

    /// The language with the best score, or nil when no language scores above zero and above every other:
    /// then the guest's current language stays.
    static func guess(_ text: String) -> VoiceLanguage? {
        let lowered = text.lowercased().replacingOccurrences(of: "\u{2019}", with: "'")
        let range = NSRange(lowered.startIndex..., in: lowered)
        let found = pattern.matches(in: lowered, range: range).compactMap { match in
            Range(match.range, in: lowered).map { String(lowered[$0]) }
        }
        let scalars = lowered.unicodeScalars
        let scores: [(VoiceLanguage, Int)] = words.map { language, set in
            var score = found.filter { word in
                set.contains(word) || set.contains(String(word.split(separator: "'", omittingEmptySubsequences: false)[0]) + "'")
            }.count
            for letter in (letters[language] ?? "").unicodeScalars {
                score += 2 * scalars.filter { $0 == letter }.count
            }
            return (language, score)
        }
        let ranked = scores.sorted { $0.1 > $1.1 }
        guard ranked[0].1 > 0, ranked[0].1 > ranked[1].1 else { return nil }
        return ranked[0].0
    }
}
