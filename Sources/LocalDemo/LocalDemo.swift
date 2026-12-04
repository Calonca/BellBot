import Foundation
import llama

@main
@MainActor
struct LocalDemo {
    static func main() async {
        let arguments = CommandLine.arguments
        guard arguments.count >= 3 else {
            print("Launch with scripts/demo-local.sh [--walkthrough].")
            exit(2)
        }
        // llama.cpp invokes its callback on worker threads. Keep errors visible during a demo.
        if ProcessInfo.processInfo.environment["BELLBOT_MODEL_LOG"] != "1" {
            llama_log_set({ @Sendable level, message, _ in
                guard level == GGML_LOG_LEVEL_ERROR, let message else { return }
                FileHandle.standardError.write(Data(String(cString: message).utf8))
            }, nil)
        }
        do {
            let session = try DemoSession(model: URL(fileURLWithPath: arguments[1]),
                                          file: URL(fileURLWithPath: arguments[2]))
            print("""
            BellBot at \(BaselWalkingGuide.hotelName), \(BaselWalkingGuide.originName), Basel · offline Mac demo
            Apertus Mini 1.5B · bundled Basel guide · fictional guest and rides
            Fixture clock: 4 December 2026, 10:00 Basel time
            Local reservation file: \(session.file.path)
            """)
            if arguments.dropFirst(3).first == "--walkthrough" {
                try await session.walkthrough()
            } else {
                print("Ask BellBot a question. Type /help for examples or /quit to leave.")
                while true {
                    print("\nGuest > ", terminator: "")
                    fflush(nil)
                    guard let input = readLine() else { break }
                    let message = input.trimmingCharacters(in: .whitespacesAndNewlines)
                    if message == "/quit" { break }
                    if message.isEmpty { continue }
                    do { print(try await session.answer(message)) }
                    catch { print("BellBot · \(error.localizedDescription)") }
                }
            }
        } catch {
            FileHandle.standardError.write(Data("BellBot · \(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }
}

@MainActor
private final class DemoSession {
    // A fixed sample clock keeps a returning guest's pickup within the fictional stay.
    static let clock = ReservationStore.calendar.date(from: DateComponents(year: 2026, month: 12, day: 4, hour: 10))!
    let file: URL
    let engine: ApertusEngine
    var store: ReservationStore
    var proposal: ReservationProposal?
    var history = [WayfinderTurn]()

    init(model: URL, file: URL) throws {
        self.file = file
        engine = ApertusEngine(modelURL: model)
        store = try ReservationStore(fileURL: file, now: { DemoSession.clock })
    }

    func answer(_ message: String) async throws -> String {
        switch message.lowercased() {
        case "/help":
            return """
            Try “Show me Kunstmuseum Basel on the map”, “Walking directions to Basel SBB”,
            “Find nearby cafés”, “Show my hotel reservation”, “Book a taxi to EuroAirport Basel”,
            or “How do you say thank you in German?”
            """
        case "confirm":
            guard let proposal else { return "There is no ride awaiting confirmation." }
            self.proposal = nil
            let saved = try store.confirm(proposal)
            return "Ride confirmed in this Mac’s demo ledger. " + Self.carDetails(saved)
        case "cancel":
            guard proposal != nil else { return "There is no open ride proposal." }
            proposal = nil
            return "Proposal discarded. Your saved ride details are unchanged."
        default:
            guard proposal == nil else { return "Review the open ride. Type CONFIRM to save it or CANCEL to discard it." }
        }

        let action = try await WayfinderRouter().route(message, model: nil, engine: engine, history: history)
        let response: String
        switch action {
        case .map(let place), .navigate(let place), .nearby(let place):
            let matches = BaselWalkingGuide.results(for: place)
            guard let first = matches.first else {
                return "The offline guide has no matches for “\(place)”. Try Basel SBB, Kunstmuseum, cafés or pharmacies."
            }
            switch action {
            case .navigate:
                let steps = first.directions.enumerated().map { "\($0.offset + 1). \($0.element)" }
                response = (["Walk from \(BaselWalkingGuide.originName) to \(Self.placeDetails(first))"] + steps).joined(separator: "\n")
            case .nearby:
                response = (["Nearby \(place)"] + matches.map(Self.placeDetails)).joined(separator: "\n")
            default:
                response = Self.map(matches)
            }
        case .stay:
            store = try reopen()
            let snapshot = store.snapshot
            let stay = snapshot.stay
            response = """
            Sample stay · \(stay.guestName) · \(stay.confirmationCode)
            \(stay.hotelName) · \(stay.roomName) · CHF \(stay.nightlyRateCHF) per night
            \(Self.date(stay.checkIn)) to \(Self.date(stay.checkOut))
            \(Self.carDetails(snapshot))
            """
        case .ride(let destination):
            store = try reopen()
            let proposed = try store.proposeCar(pickup: Self.clock.addingTimeInterval(3600), destination: destination)
            proposal = proposed
            response = """
            Review fictional ride · \(proposed.title)
            \(proposed.detail)
            Type CONFIRM to save this ride locally or CANCEL to discard it.
            """
        case .clarify(let question):
            response = question
        case .reply(let reply):
            history = Array((history + [WayfinderTurn(guest: true, text: message),
                                        WayfinderTurn(guest: false, text: reply)]).suffix(6))
            response = "Apertus Mini · \(reply)"
        }
        return response
    }

    func walkthrough() async throws {
        print("\nScripted guest session")
        func ask(_ message: String) async throws {
            print("\nGuest > \(message)")
            print(try await answer(message))
        }
        try await ask("How do you say thank you in German?")
        try await ask("And in French?")
        try await ask("Show me Kunstmuseum Basel on the map")
        try await ask("Walking directions to Basel SBB")
        try await ask("Find nearby cafés")
        try await ask("Walking directions to Atlantis")
        try await ask("Show my hotel reservation")
        try await ask("Book a taxi to EuroAirport Basel")
        guard proposal != nil, try reopen().snapshot.car == nil else {
            throw WalkthroughError("Expected an unsaved proposal before confirmation.")
        }
        print("Reopened the ledger before confirmation · no ride saved.")
        try await ask("CONFIRM")
        let reopened = try reopen().snapshot
        guard reopened.car?.destination == "EuroAirport Basel" else {
            throw WalkthroughError("The confirmed airport ride was missing from the reopened ledger.")
        }
        print("\nReopened the ledger after confirmation · \(Self.carDetails(reopened))")
    }

    private func reopen() throws -> ReservationStore {
        try ReservationStore(fileURL: file, now: { DemoSession.clock })
    }

    private static func date(_ value: Date, time: Bool = false) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.timeZone = ReservationStore.calendar.timeZone
        formatter.dateFormat = time ? "d MMM yyyy, HH:mm" : "d MMM yyyy"
        return formatter.string(from: value)
    }

    private static func carDetails(_ snapshot: ReservationSnapshot) -> String {
        guard let car = snapshot.car else { return "No ride saved." }
        return "Pickup for \(car.destination) · \(date(car.pickup, time: true)) Basel time · CHF \(car.fareCHF)."
    }

    private static func placeDetails(_ stop: BaselStop) -> String {
        "\(stop.name) · \(stop.category) · \(stop.meters) m · about \(stop.minutes) min on foot"
    }

    private static func map(_ matches: [BaselStop]) -> String {
        let width = 39, height = 17
        var grid = Array(repeating: Array(repeating: " ", count: width), count: height)
        func mark(_ point: GuidePoint, _ label: String) {
            let x = Int((point.x * Double(width - 1) / 100).rounded())
            let y = Int((point.y * Double(height - 1) / 100).rounded())
            grid[y][x] = label
        }
        // Draw the same walking paths that form the streets on the iPad schematic.
        for stop in BaselWalkingGuide.stops {
            for (start, end) in zip(stop.path, stop.path.dropFirst()) {
                let dx = end.x - start.x, dy = end.y - start.y
                let steps = max(1, Int(ceil(max(abs(dx), abs(dy)))))
                for step in 0...steps {
                    let t = Double(step) / Double(steps)
                    mark(GuidePoint(start.x + dx * t, start.y + dy * t), "·")
                }
            }
        }
        var legend = ["·  Bundled walking paths", "H  \(BaselWalkingGuide.hotelName) at \(BaselWalkingGuide.originName)"]
        for (index, stop) in matches.enumerated() {
            guard let end = stop.path.last else { continue }
            let label = String(UnicodeScalar(65 + index)!)
            mark(end, label)
            legend.append("\(label)  \(placeDetails(stop))")
        }
        mark(BaselWalkingGuide.hotel, "H")
        let border = "+" + String(repeating: "-", count: width) + "+"
        let occupied = grid.indices.filter { row in grid[row].contains { $0 != " " } }
        let top = max(0, (occupied.first ?? 0) - 1)
        let bottom = min(height - 1, (occupied.last ?? height - 1) + 1)
        return (["Central Basel · schematic · north ↑", border] + grid[top...bottom].map { "|" + $0.joined() + "|" }
                + [border] + legend).joined(separator: "\n")
    }

    private struct WalkthroughError: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}
