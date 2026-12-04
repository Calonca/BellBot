import Foundation
import simd

struct DepthTemplate: Codable {
    let coordinates: [Float]

    // ARKit mesh vertices share a topology and are already in face-local axes.
    // Center and scale to compare proportions independently of pose or distance.
    init?(vertices: [SIMD3<Float>]) {
        guard vertices.count >= 1000 else { return nil }
        let points = stride(from: 0, to: 1000, by: 10).map { vertices[$0] }
        let center = points.reduce(.zero, +) / Float(points.count)
        let centered = points.map { $0 - center }
        let scale = sqrt(centered.reduce(Float.zero) { $0 + simd_length_squared($1) } / Float(points.count))
        guard scale.isFinite, scale > 0.01 else { return nil }
        coordinates = centered.flatMap { [$0.x / scale, $0.y / scale, $0.z / scale] }
        guard isValid else { return nil }
    }

    var isValid: Bool {
        coordinates.count == 300 && coordinates.allSatisfy { $0.isFinite && abs($0) < 8 }
    }

    init?(averaging samples: [DepthTemplate]) {
        guard let first = samples.first, samples.allSatisfy({ $0.isValid }) else { return nil }
        coordinates = first.coordinates.indices.map { index in
            samples.reduce(Float.zero) { $0 + $1.coordinates[index] } / Float(samples.count)
        }
    }

    func distance(to other: DepthTemplate) -> Float {
        guard isValid, other.isValid else { return .infinity }
        let sum = zip(coordinates, other.coordinates).reduce(Float.zero) {
            let delta = $1.0 - $1.1
            return $0 + delta * delta
        }
        return sqrt(sum / Float(coordinates.count))
    }
}
