import SwiftUI

/// The guest-facing screen canvas from src/pitch/index.html, fitted to the iPad viewport.
struct BellBotAvatar: View {
    enum Mood: String { case ready, listening, thinking, speaking }
    var mood: Mood

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    private let cyan = Color(red: 89 / 255, green: 242 / 255, blue: 1)
    private let teal = Color(red: 30 / 255, green: 235 / 255, blue: 205 / 255)
    private let pink = Color(red: 1, green: 90 / 255, blue: 128 / 255)

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion || scenePhase != .active)) { frame in
            Canvas { context, size in
                draw(in: context, size: size, time: reduceMotion ? 0 : frame.date.timeIntervalSinceReferenceDate)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func oval(_ x: CGFloat, _ y: CGFloat, _ rx: CGFloat, _ ry: CGFloat) -> Path {
        Path(ellipseIn: CGRect(x: x - rx, y: y - ry, width: rx * 2, height: ry * 2))
    }

    private func draw(in context: GraphicsContext, size: CGSize, time: Double) {
        guard size.width > 0, size.height > 0 else { return }
        let scale = min(size.width / 768, size.height / 512)
        let center = CGPoint(x: size.width / 2, y: size.height / 2)
        let field = Gradient(colors: [
            Color(red: 10 / 255, green: 32 / 255, blue: 70 / 255),
            Color(red: 2 / 255, green: 6 / 255, blue: 17 / 255)
        ])
        context.fill(Path(CGRect(origin: .zero, size: size)),
                     with: .radialGradient(field, center: center, startRadius: 40 * scale,
                                           endRadius: max(size.width, size.height) * 0.62))

        var face = context
        face.translateBy(x: center.x, y: center.y)
        face.scaleBy(x: scale, y: scale)
        let lookX = mood == .thinking ? 18 : 4 * sin(time * 0.56)
        let lookY = mood == .thinking ? -14 : 2 * sin(time * 0.42)
        let blinkTime = time.truncatingRemainder(dividingBy: 4.7)
        let open = blinkTime < 0.16 ? max(0.08, 1 - sin(blinkTime / 0.16 * .pi)) : 1
        var lit = face
        lit.addFilter(.shadow(color: cyan.opacity(0.7), radius: 12 * scale))
        for side: CGFloat in [-1, 1] {
            drawEar(in: face, x: side * (size.width / (2 * scale) - 16), side: side, time: time, scale: scale)
            let cheek = CGPoint(x: side * 161 + lookX * 0.4, y: 82 + lookY * 0.3)
            face.fill(oval(cheek.x, cheek.y, 46, 46), with: .radialGradient(
                Gradient(colors: [pink.opacity(0.55), pink.opacity(0)]),
                center: cheek, startRadius: 0, endRadius: 46))
            let eye = CGPoint(x: side * 131 + lookX, y: -51 + lookY)
            lit.fill(oval(eye.x, eye.y, 52, (mood == .listening ? 78 : 74) * open), with: .color(cyan))
            if open > 0.4 {
                face.fill(oval(eye.x + 16, eye.y - 26 * open, 14, 14), with: .color(.white))
            }
        }

        if mood == .thinking {
            let angle = 216 + (time * 0.8).truncatingRemainder(dividingBy: 1) * 108
            var arc = Path()
            arc.addArc(center: CGPoint(x: lookX, y: lookY - 11), radius: 170,
                       startAngle: .degrees(angle), endAngle: .degrees(angle + 26), clockwise: false)
            lit.stroke(arc, with: .color(cyan), style: StrokeStyle(lineWidth: 8, lineCap: .round))
            for i in 0..<3 {
                let alpha = 0.3 + 0.7 * max(0, sin(time * 5 - Double(i) * 0.8))
                lit.fill(oval(lookX + Double(i - 1) * 34, lookY - 149, 10, 10), with: .color(cyan.opacity(alpha)))
            }
        }
        lit.translateBy(x: lookX * 0.6, y: lookY * 0.5)
        drawMouth(in: lit, time: time)
    }

    private func drawEar(in context: GraphicsContext, x: CGFloat, side: CGFloat, time: Double, scale: CGFloat) {
        var ear = context
        ear.translateBy(x: x, y: -41)
        let listening = mood == .listening
        if listening { ear.addFilter(.shadow(color: teal.opacity(0.85), radius: 22 * scale)) }
        ear.fill(oval(0, 0, 40, 92), with: .color(teal.opacity(listening ? 1 : 0.14)))
        guard listening else { return }
        for offset in [0.0, 0.5] {
            let phase = (time * 0.9 + offset).truncatingRemainder(dividingBy: 1)
            var arc = Path()
            arc.addArc(center: .zero, radius: 1, startAngle: .radians(-1.1), endAngle: .radians(1.1),
                       clockwise: false, transform: CGAffineTransform(scaleX: -side * (40 + phase * 50),
                                                                       y: 92 + phase * 40))
            ear.stroke(arc, with: .color(teal.opacity((1 - phase) * 0.5)), lineWidth: 4)
        }
    }

    private func drawMouth(in context: GraphicsContext, time: Double) {
        var path = Path()
        let width: CGFloat
        switch mood {
        case .ready:
            width = 22
            path.addArc(center: .zero, radius: 92, startAngle: .degrees(35), endAngle: .degrees(145), clockwise: false)
        case .listening:
            width = 13
            path.move(to: CGPoint(x: -30, y: 68))
            path.addLine(to: CGPoint(x: 30, y: 68))
        case .thinking:
            width = 14
            path.move(to: CGPoint(x: -36, y: 70))
            path.addQuadCurve(to: CGPoint(x: 36, y: 74), control: CGPoint(x: 0, y: 62))
        case .speaking:
            let opening = max(0, 0.45 + 0.35 * sin(time * 13) + 0.25 * sin(time * 7.3 + 1)
                              - (sin(time * 1.7) > 0.85 ? 0.6 : 0))
            let rx = 64 + 18 * opening
            let ry = 10 + 46 * opening
            path = oval(0, 66, rx, ry)
            width = 11
            context.fill(path, with: .color(Color(red: 106 / 255, green: 21 / 255, blue: 48 / 255)))
            if ry > 22 {
                context.fill(oval(0, 66 + ry * 0.45, rx * 0.45, ry * 0.28), with: .color(pink))
            }
        }
        context.stroke(path, with: .color(cyan), style: StrokeStyle(lineWidth: width, lineCap: .round))
    }
}
