import CoreGraphics
import CoreImage
import CoreML
import CoreVideo
import Foundation
import ImageIO

/// Open-source vision models that run on this device through Core ML, in place of Apple's Vision
/// detectors. Every result follows the Vision convention: normalized to the image, origin at its
/// bottom-left corner.
///  - Faces: YuNet 2023mar (OpenCV Zoo, MIT): box, five landmarks, score.
///  - Document corners: DocAligner LCNet100 heatmaps (DocsaidLab, Apache-2.0).
///  - People: YOLOX-Tiny, COCO person class (Megvii, Apache-2.0).
/// Sources, licenses and the conversion script live in Models/OpenVision.
enum OpenVision {
    enum Failure: Error { case modelMissing(String), unreadable }

    struct Face {
        let boundingBox: CGRect
        /// Normalized, bottom-left origin: two eyes, nose tip, two mouth corners (image left to right per pair).
        let landmarks: [CGPoint]
        let score: Float

        /// Roll from the eye line; yaw and pitch from where the nose sits between eyes and mouth.
        /// Coarse, but enough for the ±30° quality gate the face matcher applies.
        func pose(in size: CGSize) -> (roll: Double, yaw: Double, pitch: Double) {
            let p = landmarks.map { CGPoint(x: $0.x * size.width, y: $0.y * size.height) }
            let eyeL = p[0], eyeR = p[1], nose = p[2], mouth = CGPoint(x: (p[3].x + p[4].x) / 2, y: (p[3].y + p[4].y) / 2)
            let roll = atan2(eyeR.y - eyeL.y, eyeR.x - eyeL.x)
            // Undo roll, then measure the nose against the eye midpoint.
            let mid = CGPoint(x: (eyeL.x + eyeR.x) / 2, y: (eyeL.y + eyeR.y) / 2)
            func upright(_ q: CGPoint) -> CGPoint {
                let dx = q.x - mid.x, dy = q.y - mid.y
                return CGPoint(x: dx * cos(-roll) - dy * sin(-roll), y: dx * sin(-roll) + dy * cos(-roll))
            }
            let eyeSpan = max(1, hypot(eyeR.x - eyeL.x, eyeR.y - eyeL.y))
            let n = upright(nose), m = upright(mouth)
            let yaw = atan(2.2 * Double(n.x / eyeSpan))
            // A frontal face puts the nose tip a little over half way from the eyes to the mouth.
            let down = Double(m.y) == 0 ? 0.55 : Double(n.y / m.y)
            let pitch = atan(3 * (down - 0.55))
            return (Double(roll), yaw, pitch)
        }
    }

    struct DocumentCorners {
        /// Top-left, top-right, bottom-right, bottom-left as seen in the image, normalized, bottom-left origin.
        let corners: [CGPoint?]
        let confidence: [Float]
        var complete: [CGPoint]? { corners.allSatisfy { $0 != nil } ? corners.compactMap { $0 } : nil }
    }

    // MARK: Public detectors

    static func faces(in image: CGImage, minimumScore: Float = 0.6) throws -> [Face] {
        lock.lock(); defer { lock.unlock() }
        let model = try load("YuNet")
        let side = 640
        let (input, scale) = try tensor(image, side: side, fill: 0, layout: .bgr255)
        let out = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["input": input]))
        let W = CGFloat(image.width), H = CGFloat(image.height)
        var found: [(box: CGRect, points: [CGPoint], score: Float)] = []
        for stride in [8, 16, 32] {
            guard let cls = out.featureValue(for: "cls_\(stride)")?.multiArrayValue,
                  let obj = out.featureValue(for: "obj_\(stride)")?.multiArrayValue,
                  let bbox = out.featureValue(for: "bbox_\(stride)")?.multiArrayValue,
                  let kps = out.featureValue(for: "kps_\(stride)")?.multiArrayValue else { throw Failure.unreadable }
            let c = Strided(cls), o = Strided(obj), b = Strided(bbox), k = Strided(kps)
            let cols = side / stride, s = CGFloat(stride)
            for index in 0..<(cols * cols) {
                let score = sqrt(min(max(c[index, 0], 0), 1) * min(max(o[index, 0], 0), 1))
                guard score >= minimumScore else { continue }
                let col = CGFloat(index % cols), row = CGFloat(index / cols)
                let cx = (col + CGFloat(b[index, 0])) * s, cy = (row + CGFloat(b[index, 1])) * s
                let w = CGFloat(exp(b[index, 2])) * s, h = CGFloat(exp(b[index, 3])) * s
                let box = CGRect(x: (cx - w / 2) / scale, y: (cy - h / 2) / scale, width: w / scale, height: h / scale)
                let points = (0..<5).map { n in
                    CGPoint(x: (CGFloat(k[index, 2 * n]) + col) * s / scale, y: (CGFloat(k[index, 2 * n + 1]) + row) * s / scale)
                }
                found.append((box, points, score))
            }
        }
        var kept: [(box: CGRect, points: [CGPoint], score: Float)] = []
        for candidate in found.sorted(by: { $0.score > $1.score }) where kept.allSatisfy({ iou($0.box, candidate.box) < 0.3 }) {
            kept.append(candidate)
        }
        let frame = CGRect(x: 0, y: 0, width: W, height: H)
        return kept.compactMap { item in
            let box = item.box.intersection(frame)
            guard !box.isNull, box.width > 2, box.height > 2 else { return nil }
            func flip(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x / W, y: 1 - p.y / H) }
            // Pairs left to right in the image: eyes, then mouth corners.
            let eyes = [item.points[0], item.points[1]].sorted { $0.x < $1.x }
            let mouth = [item.points[3], item.points[4]].sorted { $0.x < $1.x }
            return Face(boundingBox: CGRect(x: box.minX / W, y: 1 - box.maxY / H, width: box.width / W, height: box.height / H),
                        landmarks: (eyes + [item.points[2]] + mouth).map(flip), score: item.score)
        }
    }

    /// Document corners from four heatmaps. A corner below the threshold is nil: the card is clipped or absent.
    /// A second pass on a crop around the first pass's corners gives a small card more pixels.
    static func documentCorners(in image: CGImage, threshold: Float = 0.3) throws -> DocumentCorners {
        lock.lock(); defer { lock.unlock() }
        let first = try cornersOnce(image, threshold: threshold)
        let found = first.corners.compactMap { $0 }
        guard found.count >= 2 else { return first }
        let W = CGFloat(image.width), H = CGFloat(image.height)
        let xs = found.map { $0.x * W }, ys = found.map { (1 - $0.y) * H }
        var box = CGRect(x: xs.min()!, y: ys.min()!, width: xs.max()! - xs.min()!, height: ys.max()! - ys.min()!)
        // A missing corner may lie anywhere along the card: leave generous room for it.
        let margin = found.count == 4 ? 0.25 : 0.6
        box = box.insetBy(dx: -max(box.width, box.height) * margin, dy: -max(box.width, box.height) * margin)
            .intersection(CGRect(x: 0, y: 0, width: W, height: H)).integral
        guard box.width < W * 0.8 || box.height < H * 0.8, box.width > 32, box.height > 32,
              let crop = image.cropping(to: box) else { return first }
        let second = try cornersOnce(crop, threshold: threshold)
        let corners: [CGPoint?] = (0..<4).map { k in
            guard let c = second.corners[k] else { return first.corners[k] }
            return CGPoint(x: (box.minX + c.x * box.width) / W, y: 1 - (box.minY + (1 - c.y) * box.height) / H)
        }
        return DocumentCorners(corners: corners, confidence: (0..<4).map { max(first.confidence[$0], second.confidence[$0]) })
    }

    private static func cornersOnce(_ image: CGImage, threshold: Float) throws -> DocumentCorners {
        let model = try load("DocAlignerLCNet")
        // DocAligner squashes the whole frame to 256 × 256 (no letterbox).
        let input = try squashed(image, side: 256)
        let out = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["img": input]))
        guard let heat = out.featureValue(for: "heatmap")?.multiArrayValue else { throw Failure.unreadable }
        let map = Strided(heat)
        let h = heat.shape[2].intValue, w = heat.shape[3].intValue
        var corners: [CGPoint?] = [], confidence: [Float] = []
        for k in 0..<4 {
            var peak: Float = 0
            var mask = [Bool](repeating: false, count: w * h)
            for y in 0..<h { for x in 0..<w {
                let v = map[0, k, y, x]
                peak = max(peak, v)
                mask[y * w + x] = v >= threshold
            } }
            confidence.append(peak)
            // Centroid of the largest blob, weighted by heat, as DocAligner's post-process does.
            var seen = [Bool](repeating: false, count: w * h)
            var best: (area: Int, x: Double, y: Double) = (0, 0, 0)
            for start in 0..<(w * h) where mask[start] && !seen[start] {
                var stack = [start], area = 0
                var sx = 0.0, sy = 0.0, sw = 0.0
                seen[start] = true
                while let p = stack.popLast() {
                    let px = p % w, py = p / w, v = Double(map[0, k, py, px])
                    area += 1; sx += Double(px) * v; sy += Double(py) * v; sw += v
                    for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                        let nx = px + dx, ny = py + dy
                        guard nx >= 0, ny >= 0, nx < w, ny < h else { continue }
                        let q = ny * w + nx
                        if mask[q] && !seen[q] { seen[q] = true; stack.append(q) }
                    }
                }
                if area > best.area, sw > 0 { best = (area, sx / sw, sy / sw) }
            }
            corners.append(best.area == 0 ? nil : CGPoint(x: (best.x + 0.5) / Double(w), y: 1 - (best.y + 0.5) / Double(h)))
        }
        return DocumentCorners(corners: corners, confidence: confidence)
    }

    /// Whether any person (whole or partly visible, facing any way) is in the image.
    static func containsPerson(_ image: CGImage, minimumScore: Float = 0.4) throws -> Bool {
        lock.lock(); defer { lock.unlock() }
        let model = try load("YOLOXTiny")
        let (input, _) = try tensor(image, side: 416, fill: 114 / 255, layout: .bgr255)
        let out = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["images": input]))
        guard let rows = out.featureValue(for: "output")?.multiArrayValue else { throw Failure.unreadable }
        let r = Strided(rows)
        // Rows: cx, cy, w, h, objectness, then 80 COCO class scores; person is class 0.
        for i in 0..<rows.shape[1].intValue where r[0, i, 4] * r[0, i, 5] >= minimumScore { return true }
        return false
    }

    /// A camera buffer turned upright as a CGImage, for the detectors above.
    static func image(_ buffer: CVPixelBuffer, orientation: CGImagePropertyOrientation = .up) -> CGImage? {
        let frame = CIImage(cvPixelBuffer: buffer).oriented(orientation)
        return context.createCGImage(frame, from: frame.extent)
    }

    // MARK: Plumbing

    private static let lock = NSLock()
    private static let context = CIContext()
    private static var models: [String: MLModel] = [:]

    private static func load(_ name: String) throws -> MLModel {
        if let model = models[name] { return model }
        let url: URL
        if let compiled = Bundle.main.url(forResource: name, withExtension: "mlmodelc") {
            url = compiled
        } else {
            let folder = ProcessInfo.processInfo.environment["OPEN_VISION_MODELS"] ?? "Models/OpenVision"
            let package = URL(fileURLWithPath: folder).appendingPathComponent("\(name).mlpackage")
            guard FileManager.default.fileExists(atPath: package.path) else { throw Failure.modelMissing(name) }
            url = try MLModel.compileModel(at: package)
        }
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .all
        let model = try MLModel(contentsOf: url, configuration: configuration)
        models[name] = model
        return model
    }

    private enum Layout { case bgr255, rgb01 }

    private static func pixels(_ image: CGImage, width: Int, height: Int, fill: CGFloat, draw: CGRect) throws -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        let ok = bytes.withUnsafeMutableBytes { raw -> Bool in
            guard let ctx = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
            ctx.setFillColor(gray: fill, alpha: 1)
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: draw.minX, y: CGFloat(height) - draw.maxY, width: draw.width, height: draw.height))
            return true
        }
        guard ok else { throw Failure.unreadable }
        return bytes
    }

    private static func fill(_ bytes: [UInt8], side: Int, layout: Layout) throws -> MLMultiArray {
        let array = try MLMultiArray(shape: [1, 3, NSNumber(value: side), NSNumber(value: side)], dataType: .float32)
        let plane = side * side
        array.withUnsafeMutableBufferPointer(ofType: Float.self) { buffer, _ in
            for i in 0..<plane {
                let r = Float(bytes[i * 4]), g = Float(bytes[i * 4 + 1]), b = Float(bytes[i * 4 + 2])
                switch layout {
                case .bgr255: buffer[i] = b; buffer[plane + i] = g; buffer[2 * plane + i] = r
                case .rgb01: buffer[i] = r / 255; buffer[plane + i] = g / 255; buffer[2 * plane + i] = b / 255
                }
            }
        }
        return array
    }

    /// Letterboxed into the top-left of a square; returns the scale from image to model pixels.
    private static func tensor(_ image: CGImage, side: Int, fill value: CGFloat, layout: Layout) throws -> (MLMultiArray, CGFloat) {
        let scale = min(CGFloat(side) / CGFloat(image.width), CGFloat(side) / CGFloat(image.height))
        let draw = CGRect(x: 0, y: 0, width: (CGFloat(image.width) * scale).rounded(), height: (CGFloat(image.height) * scale).rounded())
        return (try fill(pixels(image, width: side, height: side, fill: value, draw: draw), side: side, layout: layout), scale)
    }

    private static func squashed(_ image: CGImage, side: Int) throws -> MLMultiArray {
        try fill(pixels(image, width: side, height: side, fill: 0, draw: CGRect(x: 0, y: 0, width: side, height: side)),
                 side: side, layout: .rgb01)
    }

    private static func iou(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let i = a.intersection(b)
        guard !i.isNull else { return 0 }
        let inter = i.width * i.height
        return inter / (a.width * a.height + b.width * b.height - inter)
    }

    /// Reads a Core ML output by its strides (storage can be padded) in Float16 or Float32.
    private struct Strided {
        let values: [Float]
        let strides: [Int]
        init(_ array: MLMultiArray) {
            strides = array.strides.map(\.intValue)
            let count = array.shape[0].intValue * strides[0]
            switch array.dataType {
            case .float16:
                #if arch(arm64)
                values = array.withUnsafeBufferPointer(ofType: Float16.self) { $0.prefix(count).map(Float.init) }
                #else
                values = (0..<count).map { array[$0].floatValue }
                #endif
            case .float32: values = array.withUnsafeBufferPointer(ofType: Float.self) { Array($0.prefix(count)) }
            default: values = (0..<count).map { array[$0].floatValue }
            }
        }
        /// Index from the last dimensions: [i, j] for a 3-D [1, i, j] array, or a full index.
        subscript(_ index: Int...) -> Float {
            let offset = strides.count - index.count
            return values[zip(index, strides[offset...]).reduce(0) { $0 + $1.0 * $1.1 }]
        }
    }
}
