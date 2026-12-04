import Foundation

struct HeadTurnGuide {
    enum Stage {
        case center, turn, returnToCenter, complete
    }

    private(set) var stage = Stage.center
    private(set) var progress = 0.0
    private var previousTimestamp: TimeInterval?
    private var holdStart: TimeInterval?
    private var holdYaw: Float = 0
    private var baseline: Float = 0
    private var turnSkipped = false

    init(skipTurn: Bool = false) {
        guard skipTurn else { return }
        stage = .complete
        progress = 1
        turnSkipped = true
    }

    func isCentered(yaw: Float) -> Bool {
        stage != .center && abs(yaw) <= 0.21 && (turnSkipped || abs(yaw - baseline) <= 0.09)
    }

    // Yaw is camera-relative, in radians, with zero facing the camera.
    mutating func update(yaw: Float, timestamp: TimeInterval) {
        guard stage != .complete, timestamp.isFinite else { return }
        if let previousTimestamp {
            guard timestamp > previousTimestamp else { return }
            if timestamp - previousTimestamp > 0.50 { holdStart = nil }
        }
        previousTimestamp = timestamp
        guard yaw.isFinite, abs(yaw) <= 1.05 else {
            holdStart = nil
            return
        }

        switch stage {
        case .center:
            guard abs(yaw) <= 0.21 else {
                holdStart = nil
                progress = 0
                return
            }
            let fraction = hold(yaw: yaw, timestamp: timestamp, duration: 0.35)
            progress = 0.25 * fraction
            if fraction == 1 {
                baseline = (yaw + holdYaw) / 2
                stage = .turn
                holdStart = nil
            }
        case .turn:
            let offset = yaw - baseline
            let turnAngle: Float = 0.25
            progress = 0.25 + 0.30 * min(1, Double(abs(offset) / turnAngle))
            guard abs(offset) >= turnAngle else {
                holdStart = nil
                return
            }
            // A single noisy frame or alternating left/right readings cannot finish a turn.
            let fraction = hold(yaw: offset.sign == .minus ? -1 : 1,
                                timestamp: timestamp, duration: 0.18)
            progress += 0.10 * fraction
            if fraction == 1 {
                stage = .returnToCenter
                holdStart = nil
            }
        case .returnToCenter:
            let offset = abs(yaw - baseline)
            progress = 0.65 + 0.15 * max(0, 1 - Double(offset / 0.25))
            guard isCentered(yaw: yaw) else {
                holdStart = nil
                return
            }
            let fraction = hold(yaw: yaw, timestamp: timestamp, duration: 0.35)
            progress = 0.80 + 0.20 * fraction
            if fraction == 1 { stage = .complete }
        case .complete:
            break
        }
    }

    private mutating func hold(yaw: Float, timestamp: TimeInterval, duration: TimeInterval) -> Double {
        guard let start = holdStart, abs(yaw - holdYaw) <= 0.045 else {
            holdStart = timestamp
            holdYaw = yaw
            return 0
        }
        return min(1, (timestamp - start) / duration)
    }
}
