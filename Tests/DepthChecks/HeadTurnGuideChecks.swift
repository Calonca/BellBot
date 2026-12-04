import Foundation

@main
struct HeadTurnGuideChecks {
    struct Scan {
        var guide = HeadTurnGuide()
        var time = 0.0

        mutating func feed(_ yaw: Float, frames: Int = 1) {
            for _ in 0..<frames {
                guide.update(yaw: yaw, timestamp: time)
                precondition((0...1).contains(guide.progress))
                time += 0.1
            }
        }
    }

    static func main() {
        for direction: Float in [-1, 1] {
            var scan = Scan()
            let neutral: Float = 0.10 * direction
            scan.feed(neutral, frames: 5)
            precondition(scan.guide.stage == .turn && scan.guide.isCentered(yaw: neutral))
            scan.feed(neutral + 0.29 * direction, frames: 4)
            precondition(scan.guide.stage == .returnToCenter)
            scan.feed(neutral + 0.14 * direction, frames: 10)
            precondition(scan.guide.stage == .returnToCenter)
            scan.feed(neutral, frames: 6)
            precondition(scan.guide.stage == .complete && scan.guide.progress == 1)
            precondition(!scan.guide.isCentered(yaw: .nan))
            precondition(!scan.guide.isCentered(yaw: neutral + 0.14))
        }

        var scan = Scan()
        scan.feed(0.35, frames: 10)
        precondition(scan.guide.stage == .center)
        scan.feed(0)
        scan.time += 2 // Tracking gap between otherwise neutral frames.
        scan.feed(0)
        precondition(scan.guide.stage == .center)
        scan.feed(0, frames: 30)
        precondition(scan.guide.stage == .turn)
        for _ in 0..<10 {
            scan.feed(0.29)
            scan.feed(-0.29)
        }
        scan.feed(.nan)
        scan.feed(0.29)
        scan.feed(.infinity)
        scan.feed(0.29)
        scan.feed(2.0)
        scan.guide.update(yaw: 0.3, timestamp: .nan)
        for _ in 0..<10 {
            scan.guide.update(yaw: 0.3, timestamp: scan.time)
        }
        precondition(scan.guide.stage == .turn)
        print("All head-turn guide checks passed.")
    }
}
