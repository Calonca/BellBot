import Foundation

// Coordinates in the bundled, north-up schematic of central Basel.
struct GuidePoint: Equatable {
    let x: Double
    let y: Double
    init(_ x: Double, _ y: Double) { self.x = x; self.y = y }
}

struct BaselStop: Identifiable {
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

enum BaselWalkingGuide {
    static let hotelName = "Maison du Rhin"
    static let originName = "Campus Dreispitz"
    static let hotel = GuidePoint(40, 32)
    static let station = GuidePoint(53, 91)
    static let bridge = GuidePoint(51, 16)
    static let schifflaende = GuidePoint(43, 21)
    static let barfuesserplatz = GuidePoint(49, 54)
    static let cathedral = GuidePoint(59, 41)
    static let museum = GuidePoint(67, 56)
    static let gate = GuidePoint(10, 32)

    // FHNW Campus Dreispitz stands in for the hotel (src/server/src/maps/google.ts, HOTEL). The offline
    // schematic and its walking estimates below still describe central Basel: they are the no-network fallback.
    static let stops: [BaselStop] = [
        .init(name: "Basel SBB", category: "Railway station", icon: "tram.fill",
              aliases: ["sbb", "central station", "main station", "train station", "hauptbahnhof", "railway stations"], meters: 1500,
              path: [hotel, .init(42, 42), barfuesserplatz, .init(55, 63), .init(50, 80), station],
              directions: ["Walk south along Gerbergasse to Barfüsserplatz and continue uphill past the Elisabethenkirche.", "Follow Elisabethenstrasse to the station area and enter Basel SBB at Centralbahnplatz."]),
        .init(name: "Kunstmuseum Basel", category: "Art museum", icon: "building.columns.fill",
              aliases: ["kunstmuseum", "museum of fine arts", "art gallery", "art galleries", "museum", "museums"], meters: 850,
              path: [hotel, .init(42, 42), barfuesserplatz, .init(54, 50), museum],
              directions: ["Follow Gerbergasse south to Barfüsserplatz, then take Streitgasse to Freie Strasse.", "Continue uphill to Bankverein and turn left onto St. Alban-Graben. The Hauptbau is at number 16."]),
        .init(name: "Confiserie Schiesser", category: "Café", icon: "cup.and.saucer.fill",
              aliases: ["schiesser", "coffee", "coffee shops", "cafes", "bakery"], meters: 70,
              path: [hotel, .init(37, 30)], directions: ["Walk across Marktplatz to number 19, opposite the red town hall."]),
        .init(name: "Confiserie Bachmann", category: "Café", icon: "cup.and.saucer.fill",
              aliases: ["bachmann", "coffee", "coffee shops", "cafes", "bakery"], meters: 300,
              path: [hotel, schifflaende, .init(39, 20)], directions: ["Follow Eisengasse north toward the Rhine and Schifflände.", "Turn left along the river to Blumenrain 1."]),
        .init(name: "Coop Vitality Apotheke Am Marktplatz", category: "Pharmacy", icon: "cross.case.fill",
              aliases: ["pharmacies", "chemist", "drugstore", "apotheke"], meters: 100,
              path: [hotel, .init(36, 35)], directions: ["Leave Marktplatz on Hutgasse. The pharmacy is at number 15."]),
        .init(name: "Basler Münster", category: "Cathedral", icon: "building.columns.fill",
              aliases: ["basel minster", "basel cathedral", "basel munster", "church", "churches"], meters: 550,
              path: [hotel, .init(46, 41), .init(53, 44), cathedral],
              directions: ["Take Freie Strasse to Münsterberg and climb the hill.", "Continue along Rittergasse to the cathedral on Münsterplatz."]),
        .init(name: "Pfalz", category: "Viewpoint", icon: "binoculars.fill",
              aliases: ["views", "viewpoints", "viewing terrace", "rhine overlook"], meters: 600,
              path: [hotel, .init(46, 41), .init(53, 44), cathedral, .init(62, 39)],
              directions: ["Follow Freie Strasse and climb Münsterberg. Continue along Rittergasse to Münsterplatz.", "Walk around the cathedral to the Pfalz terrace overlooking the Rhine."]),
        .init(name: "Mittlere Brücke", category: "Bridge", icon: "water.waves",
              aliases: ["middle bridge", "rhine", "waterfront", "river"], meters: 350,
              path: [hotel, schifflaende, bridge],
              directions: ["Follow Eisengasse from Marktplatz to Schifflände.", "Walk out onto Mittlere Brücke for a view along the Rhine."]),
        .init(name: "Restaurant Löwenzorn", category: "Swiss restaurant", icon: "fork.knife",
              aliases: ["restaurants", "dinner", "lunch", "swiss food", "loewenzorn"], meters: 300,
              path: [hotel, .init(35, 36), .init(30, 38), .init(28, 40)],
              directions: ["Take Hutgasse and continue uphill along Spalenberg.", "Turn onto Gemsberg for Restaurant Löwenzorn at number 2."]),
        .init(name: "University Botanical Garden", category: "Garden", icon: "tree.fill",
              aliases: ["botanical gardens", "botanischer garten", "park", "parks", "gardens"], meters: 750,
              path: [hotel, .init(35, 36), .init(27, 37), .init(20, 36), gate, .init(12, 26)],
              directions: ["Climb Hutgasse and Spalenberg, then follow Spalenvorstadt to Spalentor.", "Turn north beside the gate to the garden entrance at Spalengraben 8."]),
        .init(name: "Spalentor", category: "City gate", icon: "building.columns.fill",
              aliases: ["spalen gate", "old city gate", "city gates"], meters: 650,
              path: [hotel, .init(35, 36), .init(27, 37), .init(20, 36), gate],
              directions: ["Follow Hutgasse and climb Spalenberg through the Old Town.", "Cross Petersgraben and continue along Spalenvorstadt to the medieval gate."])
    ].sorted { $0.meters < $1.meters }

    static func checkOfflineRoute() throws {
        guard let station = results(for: "Basel SBB").first, station.name == "Basel SBB",
              station.path.first == hotel, station.path.last == Self.station,
              station.directions.count == 2, station.minutes == 20,
              results(for: "cafés").map(\.name) == ["Confiserie Schiesser", "Confiserie Bachmann"] else {
            throw NSError(domain: "BaselWalkingGuide", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "Bundled station route or nearby cafés failed validation."])
        }
    }

    static func results(for query: String) -> [BaselStop] {
        func words(_ value: String) -> String {
            value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
                .lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
        }
        let term = words(query)
        if ["", "basel", "central basel", "old town", "places", "nearby places"].contains(term) { return stops }
        let paddedQuery = " " + term + " "
        return stops.filter { stop in
            ([stop.name, stop.category] + stop.aliases).contains { entry in
                let label = " " + words(entry) + " "
                return label.contains(paddedQuery) || paddedQuery.contains(label)
            }
        }
    }
}
