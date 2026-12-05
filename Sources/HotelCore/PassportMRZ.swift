import Foundation

/// Minimal output for the fictional TD3 specimens used at the kiosk.
public struct PassportMRZ: Equatable, Sendable {
    public let guestName: String
    public let documentEnding: String

    public enum ReadError: Error {
        case specimenRequired, unreadable, invalidDates
    }

    public static func parse(lines: [String], now: Date = Date()) throws -> Self {
        let rows = lines.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() }
        // OCR joins words on one line into a row and confuses 1/I, 0/O, 5/S: find the marking anywhere in a row.
        let marking = rows.map { String($0.filter { !$0.isWhitespace }.map { c -> Character in
            switch c { case "1", "|", "L": return "I"; case "0": return "O"; case "5": return "S"; default: return c }
        }) }
        guard marking.contains(where: { $0.contains("SPECIMEN") || $0.contains("SPECIMFN") || $0.contains("SPECLMEN") })
        else { throw ReadError.specimenRequired }
        let compact = rows.map { $0.filter { !$0.isWhitespace } }
        let headers = compact.indices.filter { compact[$0].hasPrefix("P<") }
        let dataRows = compact.indices.filter { compact[$0].utf8.count == 44 && !compact[$0].hasPrefix("P<") }
        guard headers.count == 1, dataRows.count == 1, let index = headers.first,
              dataRows.first == index + 1 else { throw ReadError.unreadable }
        let header = Array(compact[index].utf8)
        let data = Array(compact[index + 1].utf8)
        guard header.count == 44, compact[index].hasPrefix("P<UTO"),
              header[5...].allSatisfy({ isLetter($0) || $0 == 60 }),
              data.allSatisfy({ isLetter($0) || isDigit($0) || $0 == 60 }),
              data[10..<13].allSatisfy(isLetter), [77, 70, 60, 88].contains(data[20])
        else { throw ReadError.unreadable }

        let names = String(decoding: header[5...], as: UTF8.self)
            .trimmingCharacters(in: CharacterSet(charactersIn: "<")).components(separatedBy: "<<")
        guard names.count == 2, names.allSatisfy({ !$0.isEmpty && !$0.hasPrefix("<") }) else {
            throw ReadError.unreadable
        }
        let doc = data[0..<9].prefix { $0 != 60 }
        let optional = data[28..<42]
        let optionalValid = checked(optional, digit: data[42])
            || (optional.allSatisfy { $0 == 60 } && data[42] == 60)
        let composite = Array(data[0..<10]) + Array(data[13..<20]) + Array(data[21..<43])
        guard doc.count >= 4, data[doc.count..<9].allSatisfy({ $0 == 60 }),
              checked(data[0..<9], digit: data[9]), checked(data[13..<19], digit: data[19]),
              checked(data[21..<27], digit: data[27]), optionalValid,
              checked(composite, digit: data[43]) else { throw ReadError.unreadable }

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let today = calendar.startOfDay(for: now)
        let year = calendar.component(.year, from: today)
        // Two-digit years are resolved within the specimen program's supported windows.
        guard let birth = date(data[13..<19], years: (year - 99)...year, calendar: calendar),
              let expiry = date(data[21..<27], years: (year - 89)...(year + 10), calendar: calendar),
              birth <= today, today <= expiry else { throw ReadError.invalidDates }

        let displayName = [names[1], names[0]].map {
            $0.replacingOccurrences(of: "<", with: " ").capitalized
        }.joined(separator: " ")
        return Self(guestName: displayName, documentEnding: String(decoding: doc.suffix(4), as: UTF8.self))
    }

    private static func date(_ bytes: ArraySlice<UInt8>, years: ClosedRange<Int>, calendar: Calendar) -> Date? {
        guard bytes.allSatisfy(isDigit) else { return nil }
        let digits = bytes.map { Int($0 - 48) }
        guard let year = years.first(where: { $0 % 100 == digits[0] * 10 + digits[1] }) else { return nil }
        let components = DateComponents(year: year, month: digits[2] * 10 + digits[3], day: digits[4] * 10 + digits[5])
        guard let date = calendar.date(from: components),
              calendar.date(date, matchesComponents: components) else { return nil }
        return date
    }

    private static func isLetter(_ byte: UInt8) -> Bool { (65...90).contains(byte) }
    private static func isDigit(_ byte: UInt8) -> Bool { (48...57).contains(byte) }

    private static func checked(_ bytes: some Collection<UInt8>, digit: UInt8) -> Bool {
        guard isDigit(digit) else { return false }
        let weights = [7, 3, 1]
        var sum = 0
        for (index, byte) in bytes.enumerated() {
            let value = isDigit(byte) ? Int(byte - 48) : (isLetter(byte) ? Int(byte - 65 + 10) : 0)
            sum += value * weights[index % weights.count]
        }
        return sum % 10 == Int(digit - 48)
    }
}
