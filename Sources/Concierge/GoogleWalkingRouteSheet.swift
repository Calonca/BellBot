import GoogleMaps
import SwiftUI
import UIKit

struct GoogleWalkingRouteSheet: View {
    let stop: BaselStop
    @Environment(\.dismiss) private var dismiss
    @Environment(\.localGuestServicesOnly) private var localOnly
    @State private var route: GoogleWalkingRoute?
    @State private var routeUnavailable = false
    @State private var mapPath: GMSPath?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(stop.name).font(.title.bold())
                    Label("Walk from \(BaselWalkingGuide.originName)", systemImage: "figure.walk")
                    if let route {
                        Text(route.summary).font(.headline)
                        if let mapPath {
                            GeometryReader { geometry in
                                WalkingRouteMap(path: mapPath, destinationName: stop.name, size: geometry.size)
                                    .id(geometry.size.width)
                            }
                            .frame(height: 310)
                        } else {
                            Text("The street map is unavailable. Follow the directions below.")
                        }
                        Text("Google Maps").font(.subheadline.weight(.medium))
                        ForEach(Array(route.instructions.enumerated()), id: \.offset) { index, instruction in
                            Text("\(index + 1). \(instruction)")
                        }
                        Text("Walking routes are in beta and may be missing sidewalks or pedestrian paths.")
                            .font(.footnote)
                        ForEach(Array((route.warnings ?? []).enumerated()), id: \.offset) { _, warning in
                            Text(warning).font(.footnote)
                        }
                    } else if routeUnavailable {
                        Text("Google Maps is unavailable.").font(.headline)
                        Text("Offline city guide · About \(stop.minutes) min · \(stop.meters) m")
                        ForEach(Array(stop.directions.enumerated()), id: \.offset) { index, direction in
                            Text("\(index + 1). \(direction)")
                        }
                    } else {
                        ProgressView("Getting walking directions…")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding()
            }
            .navigationTitle("Walking directions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .task {
            guard !localOnly, !BellBotModel.forcedOffline,
                  let client = GoogleWalkingRouteClient(destination: stop) else {
                routeUnavailable = true
                return
            }
            defer { client.session.finishTasksAndInvalidate() }
            do {
                let result = try await client.route()
                try Task.checkCancellation()
                route = result
                if WalkingRouteMap.sdkReady,
                   let path = GMSPath(fromEncodedPath: result.polyline.encodedPolyline), path.count() > 1 {
                    mapPath = path
                }
            } catch {
                guard !Task.isCancelled else { return }
                routeUnavailable = true
            }
        }
    }
}

private struct WalkingRouteMap: UIViewRepresentable {
    // Register once, after the guest has requested an online route.
    static let sdkReady = GoogleWalkingRouteClient.apiKey.map { GMSServices.provideAPIKey($0) } ?? false

    let path: GMSPath
    let destinationName: String
    let size: CGSize

    func makeUIView(context: Context) -> GMSMapView {
        let options = GMSMapViewOptions()
        options.frame = CGRect(origin: .zero, size: size)
        let map = GMSMapView(options: options)
        let line = GMSPolyline(path: path)
        line.strokeColor = .systemTeal
        line.strokeWidth = 5
        line.map = map

        let start = GMSMarker(position: path.coordinate(at: 0))
        start.title = BaselWalkingGuide.originName
        start.icon = GMSMarker.markerImage(with: .systemGreen)
        start.map = map
        let end = GMSMarker(position: path.coordinate(at: path.count() - 1))
        end.title = destinationName
        end.map = map

        map.moveCamera(GMSCameraUpdate.fit(GMSCoordinateBounds(path: path), withPadding: 48))
        return map
    }

    func updateUIView(_ map: GMSMapView, context: Context) {}
}

private struct GoogleWalkingRoute: Decodable {
    struct Polyline: Decodable { let encodedPolyline: String }
    struct Leg: Decodable {
        struct Step: Decodable {
            struct Navigation: Decodable { let instructions: String? }
            let navigationInstruction: Navigation?
        }
        let steps: [Step]?
    }
    let distanceMeters: Int?
    let duration: String
    let polyline: Polyline
    let legs: [Leg]
    let warnings: [String]?

    var instructions: [String] {
        legs.flatMap { $0.steps ?? [] }.compactMap { $0.navigationInstruction?.instructions }
    }
    var summary: String {
        let seconds = Double(duration.dropLast()) ?? 0
        return "\(max(1, Int(ceil(seconds / 60)))) min · \(distanceMeters ?? 0) m"
    }
}

private struct GoogleWalkingRouteClient {
    private struct Coordinate {
        let latitude: Double
        let longitude: Double

        init(_ latitude: Double, _ longitude: Double) {
            self.latitude = latitude
            self.longitude = longitude
        }

        var waypoint: [String: Any] {
            ["location": ["latLng": ["latitude": latitude, "longitude": longitude]]]
        }
    }

    // Public pedestrian entrances shared with src/web-app/js/places.js.
    private static let origin = Coordinate(47.5326, 7.6104)  // FHNW Campus Dreispitz, as places.js and maps/google.ts
    private static let entrances: [String: Coordinate] = [
        "Basel SBB": .init(47.54746, 7.58970),
        "Kunstmuseum Basel": .init(47.554317, 7.594012),
        "Confiserie Schiesser": .init(47.558075, 7.587469),
        "Confiserie Bachmann": .init(47.560047, 7.587576),
        "Coop Vitality Apotheke Am Marktplatz": .init(47.557564, 7.587447),
        "Basler Münster": .init(47.556282, 7.591960),
        "Pfalz": .init(47.55664, 7.59291),
        "Mittlere Brücke": .init(47.56098, 7.58969),
        "Restaurant Löwenzorn": .init(47.556767, 7.586221),
        "University Botanical Garden": .init(47.558216, 7.581721),
        "Spalentor": .init(47.55823, 7.58108)
    ]

    let session: URLSession
    private let destination: Coordinate
    private let key: String

    static var apiKey: String? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "BellBotGoogleMapsKey") as? String else { return nil }
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return key.isEmpty || key.hasPrefix("$(") ? nil : key
    }

    init?(destination stop: BaselStop) {
        guard let destination = Self.entrances[stop.id], let key = Self.apiKey,
              let bundleID = Bundle.main.bundleIdentifier else { return nil }
        self.destination = destination
        self.key = key
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 20
        config.urlCache = nil
        config.httpShouldSetCookies = false
        config.httpAdditionalHeaders = ["X-Ios-Bundle-Identifier": bundleID]
        session = URLSession(configuration: config)
    }

    func route() async throws -> GoogleWalkingRoute {
        struct Response: Decodable { let routes: [GoogleWalkingRoute]? }
        let url = URL(string: "https://routes.googleapis.com/directions/v2:computeRoutes")!
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(key, forHTTPHeaderField: "X-Goog-Api-Key")
        let fields = "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.legs.steps.navigationInstruction.instructions,routes.warnings"
        request.setValue(fields, forHTTPHeaderField: "X-Goog-FieldMask")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "origin": Self.origin.waypoint, "destination": destination.waypoint,
            "travelMode": "WALK", "languageCode": "en", "units": "METRIC"
        ])
        let data = try await fetch(request)
        guard let route = try JSONDecoder().decode(Response.self, from: data).routes?.first else {
            throw URLError(.resourceUnavailable)
        }
        return route
    }

    private func fetch(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        return data
    }
}
