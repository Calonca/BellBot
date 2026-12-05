import Foundation

/// Reads the front of the event generator's fictional Swiss ID card.
enum HelblingSpecimen {
    static func parse(watermark: String, surname: String, givenName: String, number: String,
                      birth: String, expiry: String, now: Date = Date()) throws -> PassportMRZ {
        let marker = watermark.uppercased().components(separatedBy: CharacterSet.letters.inverted)
            .filter { !$0.isEmpty }.joined(separator: " ")
        // OCR misreads 1/I, 0/O and 5/S on the red stamp; accept the SPECIMEN word anywhere in it.
        let stamp = String(watermark.uppercased().filter { !$0.isWhitespace }.map { c -> Character in
            switch c { case "1", "|", "L": return "I"; case "0": return "O"; case "5": return "S"; default: return c }
        })
        guard marker.contains("SPECIMEN") || stamp.contains("SPECIMEN") || stamp.contains("SPECIMFN") else {
            throw PassportMRZ.ReadError.specimenRequired
        }
        // Mock cards carry any 6–12 letters and digits (the generator's own are TST and six digits).
        let number = number.uppercased().filter { $0.isLetter || $0.isNumber }
        // A card without a printed number reads blank: it is then matched by name only.
        guard number.isEmpty || number.range(of: #"^[A-Z0-9]{6,12}$"#, options: .regularExpression) != nil,
              [surname, givenName].allSatisfy({ value in
                  value.range(of: #"^\p{L}+(?:[ ’'-]\p{L}+)*$"#, options: .regularExpression) != nil
              }) else { throw PassportMRZ.ReadError.unreadable }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        func date(_ value: String) -> Date? {
            // OCR can drop a faint separator dot ("1609 2034"); the eight digits still read DD MM YYYY.
            guard value.range(of: #"^[0-9]{2}[. /-]?[0-9]{2}[. /-]?[0-9]{4}$"#, options: .regularExpression) != nil else { return nil }
            let digits = value.filter(\.isNumber).compactMap { $0.wholeNumberValue }
            func number(_ range: Range<Int>) -> Int { digits[range].reduce(0) { $0 * 10 + $1 } }
            let components = DateComponents(year: number(4..<8), month: number(2..<4), day: number(0..<2))
            guard let date = calendar.date(from: components), calendar.date(date, matchesComponents: components) else { return nil }
            return date
        }
        let today = calendar.startOfDay(for: now)
        // A hidden birth date reads blank; a printed one must still be a valid past date.
        let born = birth.isEmpty ? nil : date(birth)
        guard let expires = date(expiry), expires >= today, birth.isEmpty || born != nil,
              born.map({ $0 <= today && $0 < expires }) ?? true else { throw PassportMRZ.ReadError.invalidDates }
        return PassportMRZ(guestName: "\(givenName.capitalized) \(surname.capitalized)", documentEnding: number.count >= 4 ? String(number.suffix(4)) : "")
    }
}
