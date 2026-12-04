import Foundation

// Coordinates in the bundled, north-up schematic of central Zürich.
struct GuidePoint: Equatable {
    let x: Double
    let y: Double
    init(_ x: Double, _ y: Double) { self.x = x; self.y = y }
}

struct ZurichStop: Identifiable {
    let name: String
    let category: String
    let icon: String
    let aliases: [String]
    let meters: Int
    let path: [GuidePoint]
    let directions: [String]
    var id: String { name }
    var minutes: Int { Int(ceil(Double(meters) / 75)) }
}

enum ZurichWalkingGuide {
    static let hotel = GuidePoint(56, 25)
    static let bridge = GuidePoint(44, 25)
    static let station = GuidePoint(34, 24)
    static let oldTown = GuidePoint(59, 48)
    static let bellevue = GuidePoint(68, 84)

    static let stops: [ZurichStop] = [
        .init(name: "Zürich HB", category: "Railway station", icon: "tram.fill",
              aliases: ["central station", "main station", "train station", "hauptbahnhof", "hb", "railway stations"], meters: 450,
              path: [hotel, bridge, station], directions: ["Cross Bahnhofbrücke from Central toward the station.", "Continue to the station entrance at Bahnhofplatz."]),
        .init(name: "Swiss National Museum", category: "Museum", icon: "building.columns.fill",
              aliases: ["landesmuseum", "national museum", "museums"], meters: 600,
              path: [hotel, bridge, .init(42, 17), .init(36, 12)], directions: ["Cross Bahnhofbrücke and turn right onto Bahnhofquai.", "Continue toward Museumstrasse and the Landesmuseum entrance."]),
        .init(name: "Café Schober", category: "Café", icon: "cup.and.saucer.fill",
              aliases: ["coffee", "coffee shops", "cafes", "bakery", "peclard", "schober"], meters: 650,
              path: [hotel, .init(63, 33), .init(66, 46), .init(67, 51)], directions: ["Follow Niederdorfstrasse south through the old town.", "Continue to Napfgasse for Café Schober."]),
        .init(name: "Café Henrici", category: "Café", icon: "cup.and.saucer.fill",
              aliases: ["coffee", "coffee shops", "cafes", "henrici"], meters: 550,
              path: [hotel, .init(63, 33), .init(66, 46)], directions: ["Walk south along Niederdorfstrasse.", "Continue to Niederdorf’s Hirschenplatz for Café Henrici."]),
        .init(name: "Bahnhof Apotheke", category: "Pharmacy", icon: "cross.case.fill",
              aliases: ["pharmacies", "chemist", "drugstore", "apotheke"], meters: 500,
              path: [hotel, bridge, station, .init(29, 23)], directions: ["Cross Bahnhofbrücke and enter Zürich HB at Bahnhofplatz.", "Follow station signs for the pharmacy."]),
        .init(name: "Lindenhof", category: "Park & viewpoint", icon: "tree.fill",
              aliases: ["parks", "viewpoints", "lindenhof hill"], meters: 800,
              path: [hotel, bridge, .init(45, 39), .init(46, 48), .init(41, 52)], directions: ["Cross Bahnhofbrücke and follow Bahnhofquai south toward the old town.", "Continue via Schipfe and climb the steps to Lindenhof."]),
        .init(name: "Kunsthaus Zürich", category: "Art museum", icon: "building.columns.fill",
              aliases: ["kunsthaus", "art gallery", "art galleries", "museums"], meters: 1000,
              path: [hotel, .init(63, 33), .init(66, 46), .init(67, 51), .init(71, 62), .init(87, 62)], directions: ["Follow Niederdorfstrasse south and continue onto Münstergasse.", "Turn toward Kirchgasse and continue uphill to Heimplatz."]),
        .init(name: "Grossmünster", category: "Church", icon: "building.columns.fill",
              aliases: ["grossmunster", "cathedral", "churches"], meters: 850,
              path: [hotel, oldTown, .init(63, 63), .init(68, 65)], directions: ["Follow Limmatquai south, passing Rathausbrücke.", "Turn uphill from the quay toward Grossmünsterplatz."]),
        .init(name: "Zeughauskeller", category: "Swiss restaurant", icon: "fork.knife",
              aliases: ["restaurants", "dinner", "lunch", "swiss food"], meters: 1100,
              path: [hotel, bridge, station, .init(32, 40), .init(36, 55), .init(40, 70)], directions: ["Cross Bahnhofbrücke and head to Bahnhofstrasse.", "Follow Bahnhofstrasse south toward Paradeplatz and the restaurant."]),
        .init(name: "Lake Zürich", category: "Lakeside promenade", icon: "water.waves",
              aliases: ["lake", "lake zurich", "zurich lake", "bellevue", "waterfront", "zurichsee"], meters: 1300,
              path: [hotel, oldTown, .init(63, 63), bellevue], directions: ["Follow Limmatquai south along the east bank of the river.", "Continue past Bellevue to the lakeside promenade."])
    ].sorted { $0.meters < $1.meters }

    static func checkOfflineRoute() throws {
        guard let station = results(for: "Zürich HB").first, station.name == "Zürich HB",
              station.path.first == hotel, station.path.last == Self.station,
              station.directions.count == 2, station.minutes == 6,
              results(for: "cafés").map(\.name) == ["Café Henrici", "Café Schober"] else {
            throw NSError(domain: "ZurichWalkingGuide", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "Bundled station route or nearby cafés failed validation."])
        }
    }

    static func results(for query: String) -> [ZurichStop] {
        func words(_ value: String) -> String {
            value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
        }
        let term = words(query)
        if ["", "zurich", "central zurich", "old town", "places", "nearby places"].contains(term) { return stops }
        let paddedQuery = " " + term + " "
        return stops.filter { stop in
            ([stop.name, stop.category] + stop.aliases).contains { entry in
                let label = " " + words(entry) + " "
                return label.contains(paddedQuery) || paddedQuery.contains(label)
            }
        }
    }
}
