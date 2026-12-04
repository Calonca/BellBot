import SwiftUI

struct WayfinderMap: View {
    let action: WayfinderAction
    @State private var selection: String?
    @State private var walking = false
    @State private var onlineDestination: BaselStop?
    @Environment(\.localGuestServicesOnly) private var localOnly
    private let pine = Color(red: 0.10, green: 0.31, blue: 0.25)

    private var query: String {
        switch action {
        case .map(let value), .nearby(let value), .navigate(let value): return value
        default: return ""
        }
    }

    private var matches: [BaselStop] { BaselWalkingGuide.results(for: query) }
    private var selected: BaselStop? {
        matches.first { $0.id == selection } ?? matches.first
    }
    private var showsRoute: Bool {
        if case .navigate = action { return true }
        return walking
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Central Basel").font(.system(.largeTitle, design: .serif))
                HStack {
                    Label("Offline city guide", systemImage: "map")
                    Spacer()
                    Text("Schematic · North up")
                }
                .font(.caption).foregroundStyle(.secondary)
                GeometryReader { geo in
                    ZStack {
                        BaselPlan(route: showsRoute ? selected?.path : nil)
                        ForEach(matches) { stop in
                            if let end = stop.path.last {
                                Button {
                                    selection = stop.id
                                } label: {
                                    Image(systemName: stop.icon)
                                        .foregroundStyle(stop.id == selected?.id ? .white : pine)
                                        .frame(width: 27, height: 27)
                                        .background(stop.id == selected?.id ? pine : .white, in: Circle())
                                        .overlay(Circle().stroke(pine, lineWidth: 1))
                                        .padding(4)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(stop.name)
                                .position(x: geo.size.width * end.x / 100, y: geo.size.height * end.y / 100)
                                .zIndex(stop.id == selected?.id ? 2 : 1)
                            }
                        }
                        Image(systemName: "bed.double.fill")
                            .font(.caption.bold()).foregroundStyle(.white).padding(7)
                            .background(Color(red: 0.62, green: 0.32, blue: 0.13), in: Circle())
                            .accessibilityLabel("Your hotel, \(BaselWalkingGuide.hotelName), at \(BaselWalkingGuide.originName)")
                            .position(x: geo.size.width * BaselWalkingGuide.hotel.x / 100,
                                      y: geo.size.height * BaselWalkingGuide.hotel.y / 100)
                    }
                }
                .frame(height: 270)
                .clipShape(RoundedRectangle(cornerRadius: 15))
                if let selected {
                    Text(query.isEmpty ? "Explore nearby places" : "Results for “\(query)”").font(.headline)
                    ScrollView(.horizontal) {
                        HStack {
                            ForEach(matches) { stop in
                                Button {
                                    selection = stop.id
                                } label: {
                                    Label(stop.name, systemImage: stop.icon)
                                        .font(.subheadline.weight(.medium))
                                        .padding(.horizontal, 12).padding(.vertical, 9)
                                        .foregroundStyle(stop.id == selected.id ? .white : pine)
                                        .background(stop.id == selected.id ? pine : pine.opacity(0.08), in: Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                    Divider()
                    Text(selected.name).font(.title2.bold())
                    Text("\(selected.category) · About \(selected.minutes) min on foot · \(selected.meters) m from the hotel")
                        .font(.subheadline)
                    if !localOnly && !BellBotModel.forcedOffline {
                        Button {
                            onlineDestination = selected
                        } label: {
                            Label("Get walking route from Google Maps", systemImage: "map.fill")
                        }
                        .buttonStyle(.borderedProminent).tint(pine)
                    }
                    if showsRoute {
                        Label("Simulated walk from \(BaselWalkingGuide.originName)", systemImage: "figure.walk")
                            .font(.headline).foregroundStyle(pine)
                        ForEach(Array(selected.directions.enumerated()), id: \.offset) { index, step in
                            HStack(alignment: .firstTextBaseline) {
                                Text("\(index + 1).").foregroundStyle(pine).bold()
                                Text(step)
                            }
                        }
                    } else {
                        Button { walking = true } label: {
                            Label("Show walking directions", systemImage: "figure.walk")
                        }.buttonStyle(.bordered).tint(pine)
                    }
                } else {
                    Text("No local matches for “\(query)”").font(.headline)
                    Text("The bundled guide covers central Basel. Try Basel SBB, Kunstmuseum Basel, cafés or pharmacies.")
                        .font(.subheadline)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onChange(of: action) { _, _ in selection = nil; walking = false }
        .sheet(item: $onlineDestination) { stop in
            GoogleWalkingRouteSheet(stop: stop)
        }
    }
}

private struct BaselPlan: View {
    let route: [GuidePoint]?
    var body: some View {
        Canvas { context, size in
            func project(_ point: GuidePoint) -> CGPoint {
                CGPoint(x: point.x * size.width / 100, y: point.y * size.height / 100)
            }
            func line(_ points: [GuidePoint]) -> Path {
                var path = Path()
                path.addLines(points.map(project))
                return path
            }
            func stroke(_ points: [GuidePoint], _ color: Color, _ width: CGFloat) {
                context.stroke(line(points), with: .color(color),
                               style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
            }
            func area(_ points: [GuidePoint], _ color: Color) {
                var path = line(points)
                path.closeSubpath()
                context.fill(path, with: .color(color))
            }
            func label(_ name: String, _ x: Double, _ y: Double) {
                context.draw(Text(name).font(.caption2.weight(.semibold)).foregroundStyle(Color(white: 0.27)),
                             at: project(.init(x, y)))
            }
            let water = Color(red: 0.65, green: 0.82, blue: 0.85)
            let park = Color(red: 0.76, green: 0.83, blue: 0.71)
            context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(Color(red: 0.92, green: 0.90, blue: 0.85)))
            area([.init(13,21), .init(24,18), .init(26,24), .init(17,28)], park)
            area([.init(37,73), .init(47,72), .init(45,83), .init(38,81)], park)
            area([.init(22,-10), .init(46,8), .init(53,13), .init(66,21), .init(79,36), .init(104,48),
                  .init(100,55), .init(75,42), .init(62,27), .init(49,19), .init(42,14), .init(19,-2)], water)
            stroke([BaselWalkingGuide.schifflaende, BaselWalkingGuide.bridge, .init(60,8)], .white, 5)
            stroke([.init(6,57), .init(28,53), BaselWalkingGuide.barfuesserplatz, .init(60,64), .init(77,67)], .white, 3)
            stroke([.init(27,94), .init(43,90), BaselWalkingGuide.station, .init(73,86)], .white, 4)
            for stop in BaselWalkingGuide.stops { stroke(stop.path, .white.opacity(0.96), 5) }
            if let route {
                stroke(route, .white, 8)
                stroke(route, Color(red: 0.07, green: 0.37, blue: 0.31), 4)
            }
            label("Mittlere Brücke", 51, 9)
            label("Schifflände", 34, 21)
            label("Kleinbasel", 77, 13)
            label("Rhine", 86, 43)
            label("Spalentor", 11, 38)
            label(BaselWalkingGuide.originName, 39, 39)
            label("Münster", 61, 46)
            label("Barfüsserplatz", 47, 60)
            label("Kunstmuseum", 73, 61)
            label("Basel SBB", 54, 96)
        }.accessibilityHidden(true)
    }
}
