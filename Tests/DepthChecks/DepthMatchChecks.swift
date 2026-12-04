import Foundation
import simd

@main
struct DepthMatchChecks {
    static func main() throws {
        let vertices = (0..<1000).map { i -> SIMD3<Float> in
            let angle = Float(i) * 0.021
            return SIMD3(cos(angle) * 0.08, sin(angle) * 0.11, sin(2 * angle) * 0.035)
        }
        let reference = DepthTemplate(vertices: vertices)!
        func sample(at target: Float) -> DepthTemplate {
            var low: Float = 0
            var high: Float = 1
            for _ in 0..<24 {
                let change = (low + high) / 2
                let template = DepthTemplate(vertices: vertices.map { SIMD3($0.x, $0.y, $0.z * (1 - change)) })!
                if template.distance(to: reference) < target { low = change } else { high = change }
            }
            let result = DepthTemplate(vertices: vertices.map { SIMD3($0.x, $0.y, $0.z * (1 - high)) })!
            precondition(abs(result.distance(to: reference) - target) < 0.000001)
            return result
        }
        func check(_ frames: [DepthTemplate], _ expected: DepthMatch) {
            precondition(DepthMatch.evaluate(samples: frames, reference: reference) == expected)
        }

        let close = sample(at: 0.015)
        let borderline = sample(at: 0.018)
        let outside = sample(at: 0.020)
        check(Array(repeating: close, count: 12), .matched)
        check(Array(repeating: close, count: 11) + [sample(at: 0.01899)], .matched)
        check(Array(repeating: close, count: 11) + [sample(at: 0.01901)], .retry)
        check(Array(repeating: sample(at: 0.01699), count: 12), .matched)
        check(Array(repeating: sample(at: 0.01701), count: 12), .mismatch)
        check(Array(repeating: borderline, count: 11) + [close], .retry)
        check(Array(repeating: outside, count: 12), .mismatch)
        check(Array(repeating: reference, count: 11) + [close], .retry)
        check(Array(repeating: reference, count: 11), .retry)
        let invalid = try JSONDecoder().decode(DepthTemplate.self, from: Data(#"{"coordinates":[]}"#.utf8))
        check(Array(repeating: invalid, count: 12), .retry)
        precondition(DepthMatch.evaluate(samples: Array(repeating: close, count: 12), reference: invalid) == .retry)
        print("All depth-match checks passed.")
    }
}
