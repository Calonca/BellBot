import Foundation

/// Reads the front of the event generator's fictional Swiss ID card.
enum HelblingSpecimen {
    static func parse(watermark: String, surname: String, givenName: String, number: String,
                      birth: String, expiry: String, now: Date = Date()) throws -> PassportMRZ {
        let marker = watermark.uppercased().components(separatedBy: CharacterSet.letters.inverted)
            .filter { !$0.isEmpty }.joined(separator: " ")
        guard marker == "NO REAL ID SPECIMEN" else { throw PassportMRZ.ReadError.specimenRequired }
        guard number.range(of: #"^TST[0-9]{6}$"#, options: .regularExpression) != nil,
              [surname, givenName].allSatisfy({ value in
                  value.range(of: #"^\p{L}+(?:[ ’'-]\p{L}+)*$"#, options: .regularExpression) != nil
              }) else { throw PassportMRZ.ReadError.unreadable }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        func date(_ value: String) -> Date? {
            guard value.range(of: #"^[0-9]{2}[. /-][0-9]{2}[. /-][0-9]{4}$"#, options: .regularExpression) != nil else { return nil }
            let parts = value.split(whereSeparator: { !$0.isNumber }).compactMap { Int($0) }
            let components = DateComponents(year: parts[2], month: parts[1], day: parts[0])
            guard let date = calendar.date(from: components), calendar.date(date, matchesComponents: components) else { return nil }
            return date
        }
        let today = calendar.startOfDay(for: now)
        guard let born = date(birth), let expires = date(expiry), born <= today, expires >= today,
              born < expires else { throw PassportMRZ.ReadError.invalidDates }
        return PassportMRZ(guestName: "\(givenName.capitalized) \(surname.capitalized)", documentEnding: String(number.suffix(4)))
    }
}
