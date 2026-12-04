import Foundation
import Darwin

public struct HotelStay: Codable, Equatable {
    public let guestName: String
    public let hotelName: String
    public let roomName: String
    public let confirmationCode: String
    public let checkIn: Date
    public fileprivate(set) var checkOut: Date
    public let nightlyRateCHF: Int
}

public struct CarReservation: Codable, Equatable {
    public let pickup: Date
    public let destination: String
    public let fareCHF: Int
}

public struct ReservationSnapshot: Codable, Equatable {
    public fileprivate(set) var stay: HotelStay
    public fileprivate(set) var car: CarReservation?
    fileprivate var revision: UUID
}

public struct ReservationProposal: Identifiable {
    public let id = UUID()
    public let title: String
    public let detail: String
    fileprivate let revision: UUID
    fileprivate let change: Change

    fileprivate enum Change {
        case checkout(Date)
        case car(CarReservation)
        case cancelCar
    }
}

public enum ReservationError: Error, LocalizedError {
    case invalidCheckout, sameCheckout, invalidPickup, invalidDestination, carOutsideStay
    case missingCar, sameCar, staleProposal, unavailable

    public var errorDescription: String? {
        switch self {
        case .invalidCheckout: return "Choose a future checkout after check-in, within a 28-night stay."
        case .sameCheckout: return "That is already your checkout date."
        case .invalidPickup: return "Choose a future pickup during your stay, including checkout day."
        case .invalidDestination: return "Enter a destination of 1 to 100 characters on one line."
        case .carOutsideStay: return "Your car pickup falls after this checkout. Change or cancel the car first."
        case .missingCar: return "There is no car reservation to cancel."
        case .sameCar: return "This pickup and destination are already booked."
        case .staleProposal: return "Your reservation has changed. Review the current details and try again."
        case .unavailable: return "The reservation file is unavailable. Please try again."
        }
    }
}

/// Single signed-in guest's local demo ledger. Hold and use each instance on one queue.
/// File locking also serializes simultaneous confirmations from independent instances.
public final class ReservationStore {
    public static var calendar: Calendar {
        var value = Calendar(identifier: .gregorian)
        value.timeZone = TimeZone(identifier: "Europe/Zurich")!
        return value
    }

    private let fileURL: URL
    private let now: () -> Date
    public private(set) var snapshot: ReservationSnapshot

    public convenience init(fileURL: URL, now: @escaping () -> Date = Date.init) throws {
        try self.init(fileURL: fileURL, reservation: .sample, now: now)
    }

    public init(fileURL: URL, reservation: GuestReservation, now: @escaping () -> Date = Date.init) throws {
        self.fileURL = fileURL
        self.now = now
        let day = Self.calendar.startOfDay(for: now())
        let stay = HotelStay(guestName: reservation.guestName, hotelName: BaselWalkingGuide.hotelName,
                             roomName: reservation.room, confirmationCode: reservation.reference,
                             checkIn: day, checkOut: Self.day(reservation.nights, after: day), nightlyRateCHF: reservation.nightlyRateCHF)
        let seed = ReservationSnapshot(stay: stay, car: nil, revision: UUID())
        try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        snapshot = try Self.locked(fileURL) {
            if FileManager.default.fileExists(atPath: fileURL.path) {
                let existing = try Self.read(fileURL)
                guard existing.stay.confirmationCode == reservation.reference,
                      existing.stay.guestName == reservation.guestName else { throw ReservationError.unavailable }
                return existing
            }
            try Self.write(seed, to: fileURL)
            return seed
        }
    }

    public func proposeCheckout(_ date: Date) throws -> ReservationProposal {
        let checkout = Self.calendar.startOfDay(for: date)
        let change = ReservationProposal.Change.checkout(checkout)
        try validate(change, against: snapshot)
        let stay = snapshot.stay
        let nights = Self.calendar.dateComponents([.day], from: stay.checkIn, to: checkout).day!
        return ReservationProposal(title: "Change checkout",
            detail: "\(Self.format(stay.checkOut)) → \(Self.format(checkout)). \(nights) nights at CHF \(stay.nightlyRateCHF) per night. Room total CHF \(nights * stay.nightlyRateCHF).",
            revision: snapshot.revision, change: change)
    }

    public func proposeCar(pickup: Date, destination: String) throws -> ReservationProposal {
        let car = CarReservation(pickup: pickup, destination: destination.trimmingCharacters(in: .whitespacesAndNewlines), fareCHF: 85)
        let change = ReservationProposal.Change.car(car)
        try validate(change, against: snapshot)
        return ReservationProposal(title: snapshot.car == nil ? "Book a car" : "Change car reservation",
            detail: "From \(snapshot.stay.hotelName) to \(car.destination) on \(Self.format(pickup, time: true)) (Basel time). Fixed fare CHF \(car.fareCHF).",
            revision: snapshot.revision, change: change)
    }

    public func proposeCarCancellation() throws -> ReservationProposal {
        guard let car = snapshot.car else { throw ReservationError.missingCar }
        return ReservationProposal(title: "Cancel car reservation",
            detail: "Cancel the pickup to \(car.destination) on \(Self.format(car.pickup, time: true)) (Basel time). Cancellation fee CHF 0.",
            revision: snapshot.revision, change: .cancelCar)
    }

    @discardableResult
    public func confirm(_ proposal: ReservationProposal) throws -> ReservationSnapshot {
        try Self.locked(fileURL) {
            var current = try Self.read(fileURL)
            snapshot = current
            guard current.revision == proposal.revision else { throw ReservationError.staleProposal }
            try validate(proposal.change, against: current)
            switch proposal.change {
            case .checkout(let date): current.stay.checkOut = date
            case .car(let reservation): current.car = reservation
            case .cancelCar: current.car = nil
            }
            current.revision = UUID()
            try Self.write(current, to: fileURL)
            snapshot = current
            return current
        }
    }

    private func validate(_ change: ReservationProposal.Change, against current: ReservationSnapshot) throws {
        let instant = now()
        switch change {
        case .checkout(let date):
            guard date > Self.calendar.startOfDay(for: instant), date > current.stay.checkIn,
                  date <= Self.day(28, after: current.stay.checkIn) else { throw ReservationError.invalidCheckout }
            guard date != current.stay.checkOut else { throw ReservationError.sameCheckout }
            if let car = current.car, car.pickup >= Self.day(1, after: date) { throw ReservationError.carOutsideStay }
        case .car(let car):
            guard !car.destination.isEmpty, car.destination.count <= 100,
                  car.destination.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil
            else { throw ReservationError.invalidDestination }
            guard car.pickup > instant, car.pickup >= current.stay.checkIn,
                  car.pickup < Self.day(1, after: current.stay.checkOut) else { throw ReservationError.invalidPickup }
            guard car != current.car else { throw ReservationError.sameCar }
        case .cancelCar:
            guard current.car != nil else { throw ReservationError.missingCar }
        }
    }

    private static func day(_ count: Int, after date: Date) -> Date {
        calendar.date(byAdding: .day, value: count, to: date)!
    }

    private static func format(_ date: Date, time: Bool = false) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_CH")
        formatter.timeZone = calendar.timeZone
        formatter.dateStyle = .medium
        formatter.timeStyle = time ? .short : .none
        return formatter.string(from: date)
    }

    private static func read(_ url: URL) throws -> ReservationSnapshot {
        try JSONDecoder().decode(ReservationSnapshot.self, from: Data(contentsOf: url))
    }

    private static func write(_ value: ReservationSnapshot, to url: URL) throws {
        try JSONEncoder().encode(value).write(to: url, options: .atomic)
    }

    private static func locked<T>(_ url: URL, _ body: () throws -> T) throws -> T {
        let fd = open(url.appendingPathExtension("lock").path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw ReservationError.unavailable }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw ReservationError.unavailable }
        defer { flock(fd, LOCK_UN) }
        return try body()
    }
}
