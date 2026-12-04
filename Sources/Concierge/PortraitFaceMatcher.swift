import CoreGraphics
import CoreImage
import CoreML
import CoreVideo
import Foundation
import ImageIO
import Vision

/// One-to-one comparison of a document portrait and the RGB capture from the depth challenge.
/// The caller authenticates the document signature and binds the RGB capture to the challenge.
final class PortraitFaceMatcher {
    struct Result {
        let cosineSimilarity: Double
        // Operating points for the bundled demo embedder and its synthetic fixtures.
        static let threshold = 0.65
        static let rejectThreshold = 0.30
        var isMatch: Bool { cosineSimilarity >= Self.threshold }
        var isMismatch: Bool { cosineSimilarity <= Self.rejectThreshold }
    }

    enum Failure: LocalizedError {
        case modelUnavailable, unreadablePortrait, faceCount, missingLandmarks, invalidEmbedding
        case smallFace, pose, lowLight, glare, blur

        var errorDescription: String? {
            switch self {
            case .modelUnavailable: return "The on-device face model is unavailable."
            case .unreadablePortrait: return "The passport portrait could not be decoded."
            case .faceCount: return "Both the passport portrait and camera frame must show exactly one face."
            case .missingLandmarks: return "Keep your eyes, nose and mouth visible. Move glasses that cause reflections."
            case .invalidEmbedding: return "The face comparison could not be completed."
            case .smallFace: return "Move closer so the face fills more of the frame."
            case .pose: return "Face the camera straight on and hold the document flat."
            case .lowLight: return "Move into better light and light the face evenly."
            case .glare: return "Angle the ID away from glare and use even lighting."
            case .blur: return "Hold still and keep the face and ID photo in focus."
            }
        }

        var isQualityFailure: Bool {
            switch self {
            case .modelUnavailable, .invalidEmbedding: return false
            default: return true
            }
        }
    }

    private let model: MLModel
    private let context = CIContext(options: [.cacheIntermediates: false, .useSoftwareRenderer: true])
    private static let size = 128

    init(modelURL: URL? = nil) throws {
        guard let url = modelURL ?? Bundle.main.url(forResource: "BellBotFace", withExtension: "mlmodelc") else {
            throw Failure.modelUnavailable
        }
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .cpuOnly
        model = try MLModel(contentsOf: url, configuration: configuration)
    }

    func compare(portraitData: Data, livePixelBuffer: CVPixelBuffer,
                 orientation: CGImagePropertyOrientation, expectedRawFaceCenter: CGPoint? = nil,
                 documentPortrait: Data? = nil) throws -> Result {
        let (frame, center) = try Self.oriented(livePixelBuffer, orientation, expectedRawFaceCenter)
        return try compare(portraitData: portraitData, frame: frame, expectedFaceCenter: center,
                           documentPortrait: documentPortrait)
    }

    /// The appearance embedding of the one face at `expectedRawFaceCenter`, with the same quality gates as
    /// enrollment. Stored with the stay so the lobby camera can name a returning guest.
    func liveEmbedding(livePixelBuffer: CVPixelBuffer, orientation: CGImagePropertyOrientation,
                       expectedRawFaceCenter: CGPoint) throws -> [Double] {
        let (frame, center) = try Self.oriented(livePixelBuffer, orientation, expectedRawFaceCenter)
        return try embedding(from: frame, expectedFaceCenter: center)
    }

    /// For each face center (top-left normalized, unrotated buffer), the embedding of the face that contains
    /// it, or nil when that face is too small or its landmarks are unreadable. One Vision pass per frame.
    /// No quality gate beyond that: a debug label is a best guess, never an access decision.
    func embeddings(livePixelBuffer: CVPixelBuffer, orientation: CGImagePropertyOrientation,
                    rawCenters: [CGPoint]) throws -> [[Double]?] {
        let (frame, _) = try Self.oriented(livePixelBuffer, orientation, nil)
        let upright = frame.transformed(by: CGAffineTransform(translationX: -frame.extent.minX, y: -frame.extent.minY))
        guard let visibleImage = context.createCGImage(upright, from: upright.extent) else { throw Failure.invalidEmbedding }
        let request = VNDetectFaceLandmarksRequest()
        try VNImageRequestHandler(cgImage: visibleImage, orientation: .up).perform([request])
        let faces = request.results ?? []
        return rawCenters.map { point in
            guard let center = try? Self.oriented(livePixelBuffer, orientation, point).1,
                  let face = faces.first(where: { $0.boundingBox.contains(center) }) else { return nil }
            let rect = VNImageRectForNormalizedRect(face.boundingBox, Int(upright.extent.width), Int(upright.extent.height))
            guard min(rect.width, rect.height) >= 40 else { return nil }
            return try? alignedEmbedding(upright, face: face)
        }
    }

    /// The camera buffer turned upright, and an optional AR face center mapped into it (lower-left normalized).
    private static func oriented(_ buffer: CVPixelBuffer, _ orientation: CGImagePropertyOrientation,
                                 _ rawCenter: CGPoint?) throws -> (CIImage, CGPoint?) {
        let raw = CIImage(cvPixelBuffer: buffer)
        let frame = raw.oriented(orientation)
        let center = try rawCenter.map { point -> CGPoint in
            guard (0...1).contains(point.x), (0...1).contains(point.y) else { throw Failure.faceCount }
            // AR provides a top-left normalized image point. Apply the same EXIF transform as the pixels.
            let rawPoint = CGPoint(x: raw.extent.minX + point.x * raw.extent.width,
                                   y: raw.extent.minY + (1 - point.y) * raw.extent.height)
            let oriented = rawPoint.applying(raw.orientationTransform(forExifOrientation: Int32(orientation.rawValue)))
            return CGPoint(x: (oriented.x - frame.extent.minX) / frame.extent.width,
                           y: (oriented.y - frame.extent.minY) / frame.extent.height)
        }
        return (frame, center)
    }

    /// Accepts an upright, unmirrored CGImage. The AR capture entry point accepts EXIF orientation.
    func compare(portraitData: Data, liveImage: CGImage) throws -> Result {
        try compare(portraitData: portraitData, frame: CIImage(cgImage: liveImage))
    }

    private func portraitEmbedding(_ portraitData: Data) throws -> [Double] {
        // ImageIO applies the signed portrait's own EXIF rotation and bounds its decoded size.
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1536
        ]
        guard let source = CGImageSourceCreateWithData(portraitData as CFData, nil),
              CGImageSourceGetCount(source) == 1,
              let portrait = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw Failure.unreadablePortrait
        }
        return try embedding(from: CIImage(cgImage: portrait))
    }

    private func compare(portraitData: Data, frame: CIImage, expectedFaceCenter: CGPoint? = nil,
                         documentPortrait: Data? = nil) throws -> Result {
        let reference = try portraitEmbedding(portraitData)
        let scanned = try documentPortrait.map(portraitEmbedding)
        let presenter = try embedding(from: frame, expectedFaceCenter: expectedFaceCenter)
        // Finish all quality checks before a comparison can return a negative.
        func similarity(_ other: [Double]) -> Double {
            zip(other, presenter).reduce(0.0) { $0 + $1.0 * $1.1 }
        }
        let cosine = min(similarity(reference), scanned.map(similarity) ?? 1)
        guard cosine.isFinite else { throw Failure.invalidEmbedding }
        return Result(cosineSimilarity: min(1, max(-1, cosine)))
    }

    private func embedding(from image: CIImage, expectedFaceCenter: CGPoint? = nil) throws -> [Double] {
        let upright = image.transformed(by: CGAffineTransform(translationX: -image.extent.minX, y: -image.extent.minY))
        guard let visibleImage = context.createCGImage(upright, from: upright.extent) else {
            throw Failure.invalidEmbedding
        }
        let request = VNDetectFaceLandmarksRequest()
        try VNImageRequestHandler(cgImage: visibleImage, orientation: .up).perform([request])
        guard let faces = request.results, faces.count == 1 else { throw Failure.faceCount }
        if let center = expectedFaceCenter, !faces[0].boundingBox.contains(center) { throw Failure.faceCount }
        try checkQuality(upright, face: faces[0])
        return try alignedEmbedding(upright, face: faces[0])
    }

    private func alignedEmbedding(_ upright: CIImage, face: VNFaceObservation) throws -> [Double] {
        let points = try Self.landmarks(of: face, in: upright.extent.size)
        let aligned = upright.transformed(by: try Self.alignment(from: points))

        let side = Self.size
        let bounds = CGRect(x: 0, y: 0, width: side, height: side)
        var buffer: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, side, side, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess,
              let buffer else { throw Failure.invalidEmbedding }
        guard CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { throw Failure.invalidEmbedding }
        guard let pixels = CVPixelBufferGetBaseAddress(buffer) else {
            CVPixelBufferUnlockBaseAddress(buffer, [])
            throw Failure.invalidEmbedding
        }
        context.render(aligned, toBitmap: pixels, rowBytes: CVPixelBufferGetBytesPerRow(buffer),
                       bounds: bounds, format: .BGRA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
        CVPixelBufferUnlockBaseAddress(buffer, [])
        let input = try MLDictionaryFeatureProvider(dictionary: ["face": MLFeatureValue(pixelBuffer: buffer)])
        let output = try model.prediction(from: input)
        guard let vector = output.featureValue(for: "embedding")?.multiArrayValue, vector.count == 256 else {
            throw Failure.invalidEmbedding
        }
        let values = (0..<vector.count).map { vector[$0].doubleValue }
        let norm = sqrt(values.reduce(0.0) { $0 + $1 * $1 })
        guard norm.isFinite, norm > 0 else { throw Failure.invalidEmbedding }
        return values.map { $0 / norm }
    }

    private func checkQuality(_ image: CIImage, face: VNFaceObservation) throws {
        let rect = VNImageRectForNormalizedRect(face.boundingBox, Int(image.extent.width), Int(image.extent.height))
        guard min(rect.width, rect.height) >= 64 else { throw Failure.smallFace }
        let angles = [face.yaw, face.pitch, face.roll].compactMap { $0?.doubleValue }
        guard angles.allSatisfy({ abs($0) <= .pi / 6 }) else { throw Failure.pose }
        let side = 64
        let sample = image.cropped(to: rect)
            .transformed(by: .init(translationX: -rect.minX, y: -rect.minY))
            .transformed(by: .init(scaleX: CGFloat(side) / rect.width, y: CGFloat(side) / rect.height))
        var pixels = [UInt8](repeating: 0, count: side * side)
        pixels.withUnsafeMutableBytes { bytes in
            context.render(sample, toBitmap: bytes.baseAddress!, rowBytes: side,
                           bounds: CGRect(x: 0, y: 0, width: side, height: side), format: .L8,
                           colorSpace: CGColorSpaceCreateDeviceGray())
        }
        let mean = Double(pixels.reduce(0) { $0 + Int($1) }) / Double(pixels.count)
        guard mean >= 35 else { throw Failure.lowLight }
        guard mean <= 235 else { throw Failure.glare }
        var edgeEnergy = 0
        for y in 1..<(side - 1) {
            for x in 1..<(side - 1) {
                let i = y * side + x
                let laplacian = 4 * Int(pixels[i]) - Int(pixels[i-1]) - Int(pixels[i+1])
                    - Int(pixels[i-side]) - Int(pixels[i+side])
                edgeEnergy += laplacian * laplacian
            }
        }
        guard edgeEnergy > 12 * (side - 2) * (side - 2) else { throw Failure.blur }
    }

    private static func landmarks(of face: VNFaceObservation, in size: CGSize) throws -> [CGPoint] {
        guard let landmarks = face.landmarks else { throw Failure.missingLandmarks }
        // Both Vision's pointsInImage and Core Image use a lower-left origin.
        func center(_ region: VNFaceLandmarkRegion2D?) -> CGPoint? {
            guard let points = region?.pointsInImage(imageSize: size), !points.isEmpty else { return nil }
            return centroid(points)
        }
        guard let eyeA = center(landmarks.leftEye), let eyeB = center(landmarks.rightEye),
              let nose = landmarks.noseCrest?.pointsInImage(imageSize: size).min(by: { $0.y < $1.y }),
              let lips = landmarks.outerLips?.pointsInImage(imageSize: size),
              let leftCorner = lips.min(by: { $0.x < $1.x }), let rightCorner = lips.max(by: { $0.x < $1.x }),
              hypot(eyeA.x - eyeB.x, eyeA.y - eyeB.y) >= 12, rightCorner.x > leftCorner.x else {
            throw Failure.missingLandmarks
        }
        let eyes = [eyeA, eyeB].sorted { $0.x < $1.x }
        return eyes + [nose, leftCorner, rightCorner]
    }

    private static func centroid(_ points: [CGPoint]) -> CGPoint {
        let sum = points.reduce(CGPoint.zero) { CGPoint(x: $0.x + $1.x, y: $0.y + $1.y) }
        return CGPoint(x: sum.x / CGFloat(points.count), y: sum.y / CGFloat(points.count))
    }

    private static func alignment(from source: [CGPoint]) throws -> CGAffineTransform {
        // Five canonical landmarks from Intel's face-reidentification-retail-0095 model card.
        let canonical = [
            CGPoint(x: 0.31556875, y: 0.4615741071428571), CGPoint(x: 0.6826229166666667, y: 0.4615741071428571),
            CGPoint(x: 0.5002625, y: 0.6405053571428571), CGPoint(x: 0.349471875, y: 0.8246919642857142),
            CGPoint(x: 0.6534364583333333, y: 0.8246919642857142)
        ]
        let target = canonical.map { CGPoint(x: $0.x * CGFloat(size), y: (1 - $0.y) * CGFloat(size)) }
        let src = centroid(source), dst = centroid(target)
        var dot: CGFloat = 0, cross: CGFloat = 0, energy: CGFloat = 0
        for (point, anchor) in zip(source, target) {
            let x = point.x - src.x, y = point.y - src.y
            let u = anchor.x - dst.x, v = anchor.y - dst.y
            dot += x * u + y * v
            cross += x * v - y * u
            energy += x * x + y * y
        }
        guard energy > 0 else { throw Failure.missingLandmarks }
        let a = dot / energy, b = cross / energy
        guard a.isFinite, b.isFinite, a * a + b * b > 0 else { throw Failure.missingLandmarks }
        return CGAffineTransform(a: a, b: b, c: -b, d: a,
                                 tx: dst.x - a * src.x + b * src.y, ty: dst.y - b * src.x - a * src.y)
    }
}
