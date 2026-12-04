import SwiftUI

struct WayfinderMap: View {
    let action: WayfinderAction
    @State private var selection: String?
    @State private var walking = false
    private let pine = Color(red: 0.10, green: 0.31, blue: 0.25)

    private var query: String {
        switch action {
        case .map(let value), .nearby(let value), .navigate(let value): return value
        default: return ""
        }
    }

    private var matches: [ZurichStop] { ZurichWalkingGuide.results(for: query) }
    private var selected: ZurichStop? {
        matches.first { $0.id == selection } ?? matches.first
    }
    private var showsRoute: Bool {
        if case .navigate = action { return true }
        return walking
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Central Zürich").font(.system(.largeTitle, design: .serif))
                HStack {
                    Label("Offline city guide", systemImage: "map")
                    Spacer()
                    Text("Schematic · North up")
                }
                .font(.caption).foregroundStyle(.secondary)
                GeometryReader { geo in
                    ZStack {
                        ZurichPlan(route: showsRoute ? selected?.path : nil)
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
                            .accessibilityLabel("Your hotel at Zürich Central")
                            .position(x: geo.size.width * ZurichWalkingGuide.hotel.x / 100,
                                      y: geo.size.height * ZurichWalkingGuide.hotel.y / 100)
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
                    if showsRoute {
                        Label("Simulated walk from Zürich Central", systemImage: "figure.walk")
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
                    Text("The bundled guide covers central Zürich. Try Zürich HB, Kunsthaus, cafés or pharmacies.")
                        .font(.subheadline)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .onChange(of: action) { _, _ in selection = nil; walking = false }
    }
}

private struct ZurichPlan: View {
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
            area([.init(25,0), .init(47,0), .init(39,15), .init(29,17)], park)
            area([.init(34,46), .init(46,41), .init(49,54), .init(40,60)], park)
            area([.init(0,16), .init(33,19), .init(36,27), .init(0,24)], Color(white: 0.78))
            area([.init(45,0), .init(55,0), .init(53,23), .init(57,45), .init(60,62), .init(65,84),
                  .init(76,100), .init(28,100), .init(50,87), .init(57,82), .init(53,63), .init(49,47), .init(46,25)], water)
            for stop in ZurichWalkingGuide.stops { stroke(stop.path, .white.opacity(0.96), 5) }
            stroke([.init(21,52), .init(36,55), .init(46,48), .init(59,48), .init(67,51), .init(93,43)], .white, 3)
            stroke([.init(24,77), .init(40,70), .init(49,63), .init(63,63), .init(71,62)], .white, 3)
            stroke([.init(39,90), .init(53,84), .init(68,84), .init(91,84)], .white, 4)
            if let route {
                stroke(route, .white, 8)
                stroke(route, Color(red: 0.07, green: 0.37, blue: 0.31), 4)
            }
            label("Platzspitz", 32, 6)
            label("Bahnhofstrasse", 18, 49)
            label("Niederdorf", 80, 37)
            label("Limmat", 53, 57)
            label("Central", 64, 19)
            label("Zürichsee", 53, 94)
        }.accessibilityHidden(true)
    }
}
