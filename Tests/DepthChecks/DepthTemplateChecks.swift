// Run on macOS with swiftc Sources/Concierge/DepthTemplate.swift Tests/DepthChecks/DepthTemplateChecks.swift -o /tmp/DepthTemplateChecks && /tmp/DepthTemplateChecks
import Foundation
import simd

@main
struct DepthTemplateChecks {
    static func main() throws {
        let points = (0..<1000).map { index -> SIMD3<Float> in
            let t = Float(index) * 0.021
            return SIMD3<Float>(cos(t) * 0.08, sin(t) * 0.11, sin(t * 2) * 0.035)
        }
        let original = DepthTemplate(vertices: points)!
        let moved = DepthTemplate(vertices: points.map { $0 * 1.2 + SIMD3<Float>(1, 2, 3) })!
        let altered = DepthTemplate(vertices: points.map { SIMD3<Float>($0.x, $0.y, $0.z * 0.6) })!
        precondition(original.distance(to: moved) < 0.00005)
        precondition(original.distance(to: altered) > 0.019)
        precondition(DepthTemplate(averaging: [original, moved])!.distance(to: original) < 0.00005)
        precondition(DepthTemplate(vertices: Array(repeating: .zero, count: 1000)) == nil)
        precondition(DepthTemplate(vertices: []) == nil)
        let restored = try JSONDecoder().decode(DepthTemplate.self, from: JSONEncoder().encode(original))
        precondition(restored.distance(to: original) == 0)
        print("All depth-template checks passed.")
    }
}
