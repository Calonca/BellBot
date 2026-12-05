import CoreGraphics
import CoreML
import Foundation

/// One line of printed text, read on this device by PaddleOCR PP-OCRv5 (Apache-2.0) through Core ML.
/// Boxes follow the Vision convention: normalized to the image, origin at its bottom-left corner.
struct ReadLine {
    let string: String
    let confidence: Float
    let boundingBox: CGRect
    /// One box per Character of `string`, from the CTC time steps that emitted it.
    let characterBoxes: [CGRect]

    func boundingBox(for range: Range<String.Index>) -> CGRect? {
        let lower = string.distance(from: string.startIndex, to: range.lowerBound)
        let upper = string.distance(from: string.startIndex, to: range.upperBound)
        guard lower < upper, upper <= characterBoxes.count else { return nil }
        return characterBoxes[lower..<upper].reduce(CGRect.null) { $0.union($1) }
    }
}

enum PaddleTextReader {
    enum Failure: Error { case modelMissing(String), unreadable }

    /// Latin reads accented names (é, ü, ø, ß, ł …). English is steadier on digits and MRZ filler.
    enum Script: CaseIterable {
        case latin, english
        var model: String { self == .latin ? "PPOCRv5LatinRec" : "PPOCRv5Rec" }
        var dictionary: String { self == .latin ? "ppocrv5_latin_dict" : "ppocrv5_en_dict" }
    }

    private static let detSide = 1024
    private static let recHeight = 48, recWidth = 1280, recStride = 8

    private struct Recognizer {
        let model: MLModel
        let alphabet: [String]
    }

    private struct Models {
        let det: MLModel
        let rec: [Script: Recognizer]
    }

    private static let lock = NSLock()
    private static var loaded: Models?

    /// The app bundle holds the compiled models. The macOS checks point PPOCR_MODELS at
    /// Models/TextRecognition, where the packages compile on first use.
    private static func models() throws -> Models {
        if let loaded { return loaded }
        func locate(_ name: String) throws -> URL {
            if let url = Bundle.main.url(forResource: name, withExtension: "mlmodelc") { return url }
            let folder = ProcessInfo.processInfo.environment["PPOCR_MODELS"] ?? "Models/TextRecognition"
            let package = URL(fileURLWithPath: folder).appendingPathComponent("\(name).mlpackage")
            guard FileManager.default.fileExists(atPath: package.path) else { throw Failure.modelMissing(name) }
            return try MLModel.compileModel(at: package)
        }
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .all
        var rec: [Script: Recognizer] = [:]
        for script in Script.allCases {
            let dictURL = Bundle.main.url(forResource: script.dictionary, withExtension: "txt")
                ?? URL(fileURLWithPath: ProcessInfo.processInfo.environment["PPOCR_MODELS"] ?? "Models/TextRecognition")
                    .appendingPathComponent("\(script.dictionary).txt")
            guard let dict = try? String(contentsOf: dictURL, encoding: .utf8) else { throw Failure.modelMissing(script.dictionary) }
            // Class 0 is the CTC blank; the last class is a space.
            let alphabet = [""] + dict.components(separatedBy: "\n").filter { !$0.isEmpty } + [" "]
            rec[script] = Recognizer(model: try MLModel(contentsOf: locate(script.model), configuration: configuration),
                                     alphabet: alphabet)
        }
        let models = Models(det: try MLModel(contentsOf: locate("PPOCRv5Det"), configuration: configuration), rec: rec)
        loaded = models
        return models
    }

    /// Detects and reads every text line, top to bottom.
    static func read(_ image: CGImage) throws -> [ReadLine] {
        lock.lock(); defer { lock.unlock() }
        let models = try models()
        let boxes = try detect(image, model: models.det)
        let w = CGFloat(image.width), h = CGFloat(image.height)
        return try boxes.compactMap { box in
            guard var line = try recognize(image, box: box, with: models.rec[.latin]!), !line.text.isEmpty else { return nil }
            // A machine-readable zone line: the English model keeps O/0 and I/1 apart there.
            if line.text.contains("<"), let english = try recognize(image, box: box, with: models.rec[.english]!) {
                line = english
            }
            // Pixel boxes have a top-left origin; flip to Vision's bottom-left normalized space.
            func normalized(_ r: CGRect) -> CGRect {
                CGRect(x: r.minX / w, y: 1 - r.maxY / h, width: r.width / w, height: r.height / h)
            }
            return ReadLine(string: line.text, confidence: line.confidence,
                            boundingBox: normalized(box), characterBoxes: line.characters.map(normalized))
        }
    }

    /// Reads an image that holds a single line of text, such as one field cropped from a card.
    static func readLine(_ image: CGImage, script: Script = .latin) throws -> (string: String, confidence: Float)? {
        lock.lock(); defer { lock.unlock() }
        let box = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        return try recognize(image, box: box, with: models().rec[script]!).map { ($0.text, $0.confidence) }
    }

    /// Reads a single-line name with both models. When they agree apart from accents, the Latin
    /// reading keeps its accents; when they disagree on the letters themselves, English wins: it
    /// is steadier on plain capitals, and the Latin model can add a letter at a crop edge.
    static func readName(_ image: CGImage) throws -> (string: String, confidence: Float)? {
        let latin = try readLine(image, script: .latin), english = try readLine(image, script: .english)
        guard let latin else { return english }
        guard let english else { return latin }
        return skeleton(latin.string) == skeleton(english.string) ? latin : english
    }

    /// Letters without accents, so "Søren", "Soren" and "SOREN" compare equal. ß folds with the
    /// B the English model reads in its place.
    private static func skeleton(_ text: String) -> String {
        let plain: [Character: String] = ["ø": "o", "ł": "l", "đ": "d", "ß": "b", "æ": "ae", "œ": "oe", "ı": "i"]
        return text.lowercased().folding(options: .diacriticInsensitive, locale: nil)
            .map { plain[$0] ?? String($0) }.joined()
    }

    /// Text regions only, normalized with a bottom-left origin.
    static func textBoxes(_ image: CGImage) throws -> [CGRect] {
        lock.lock(); defer { lock.unlock() }
        let w = CGFloat(image.width), h = CGFloat(image.height)
        return try detect(image, model: models().det).map {
            CGRect(x: $0.minX / w, y: 1 - $0.maxY / h, width: $0.width / w, height: $0.height / h)
        }
    }

    // MARK: Detection (DB head: probability map → connected components → unclipped boxes)

    private static func rgba(_ image: CGImage, width: Int, height: Int, fill: CGFloat,
                             draw: CGRect, crop: CGRect? = nil) -> [UInt8]? {
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let ok = pixels.withUnsafeMutableBytes { raw -> Bool in
            guard let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
            context.setFillColor(gray: fill, alpha: 1)
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            context.interpolationQuality = .high
            let source = crop.flatMap { image.cropping(to: $0) } ?? image
            // CGContext draws bottom-up: flip the destination so row 0 is the top.
            context.draw(source, in: CGRect(x: draw.minX, y: CGFloat(height) - draw.maxY, width: draw.width, height: draw.height))
            return true
        }
        return ok ? pixels : nil
    }

    private static func detect(_ image: CGImage, model: MLModel) throws -> [CGRect] {
        let W = CGFloat(image.width), H = CGFloat(image.height)
        let side = detSide
        let scale = min(CGFloat(side) / W, CGFloat(side) / H)
        let dw = max(1, Int((W * scale).rounded())), dh = max(1, Int((H * scale).rounded()))
        guard let pixels = rgba(image, width: side, height: side, fill: 1,
                                draw: CGRect(x: 0, y: 0, width: dw, height: dh)) else { throw Failure.unreadable }
        let input = try MLMultiArray(shape: [1, 3, NSNumber(value: side), NSNumber(value: side)], dataType: .float32)
        let plane = side * side
        let mean: [Float] = [0.485, 0.456, 0.406], std: [Float] = [0.229, 0.224, 0.225]
        input.withUnsafeMutableBufferPointer(ofType: Float.self) { buffer, _ in
            for i in 0..<plane {
                // The model was trained on BGR input.
                let b = Float(pixels[i*4 + 2]), g = Float(pixels[i*4 + 1]), r = Float(pixels[i*4])
                buffer[i] = (b / 255 - mean[0]) / std[0]
                buffer[plane + i] = (g / 255 - mean[1]) / std[1]
                buffer[2*plane + i] = (r / 255 - mean[2]) / std[2]
            }
        }
        let output = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["x": input]))
        guard let map = output.featureValue(for: "y")?.multiArrayValue else { throw Failure.unreadable }
        let prob = floats(map)
        let row = map.strides[2].intValue

        var label = [Int32](repeating: 0, count: plane)
        var boxes: [CGRect] = []
        var stack: [Int] = []
        var next: Int32 = 0
        for y in 0..<dh {
            for x in 0..<dw where prob[y*row + x] > 0.3 && label[y*side + x] == 0 {
                next += 1
                var minX = x, maxX = x, minY = y, maxY = y, count = 0
                var score: Float = 0
                stack.append(y*side + x)
                label[y*side + x] = next
                while let p = stack.popLast() {
                    let px = p % side, py = p / side
                    count += 1; score += prob[py*row + px]
                    minX = min(minX, px); maxX = max(maxX, px); minY = min(minY, py); maxY = max(maxY, py)
                    for dy in -1...1 {
                        for dx in -1...1 where dx != 0 || dy != 0 {
                            let nx = px + dx, ny = py + dy
                            guard nx >= 0, ny >= 0, nx < dw, ny < dh else { continue }
                            let q = ny*side + nx
                            if label[q] == 0 && prob[ny*row + nx] > 0.3 { label[q] = next; stack.append(q) }
                        }
                    }
                }
                guard count >= 10, score / Float(count) >= 0.6 else { continue }
                // Unclip by area × 1.5 / perimeter, as PaddleOCR's DB post-process does.
                let bw = CGFloat(maxX - minX + 1), bh = CGFloat(maxY - minY + 1)
                let d = CGFloat(count) * 1.5 / (2 * (bw + bh))
                let box = CGRect(x: (CGFloat(minX) - d) / scale, y: (CGFloat(minY) - d) / scale,
                                 width: (bw + 2*d) / scale, height: (bh + 2*d) / scale)
                    .intersection(CGRect(x: 0, y: 0, width: W, height: H)).integral
                if box.width >= 3, box.height >= 3 { boxes.append(box) }
            }
        }
        return boxes.sorted { abs($0.minY - $1.minY) > 0.5 * min($0.height, $1.height) ? $0.minY < $1.minY : $0.minX < $1.minX }
    }

    /// Core ML hands back Float16 from the half-precision models; read either.
    /// The storage can be padded past `count`: index it with the array's strides.
    private static func floats(_ array: MLMultiArray) -> [Float] {
        let count = array.shape[0].intValue * array.strides[0].intValue
        switch array.dataType {
        case .float16:
            #if arch(arm64)
            return array.withUnsafeBufferPointer(ofType: Float16.self) { $0.prefix(count).map(Float.init) }
            #else
            return (0..<count).map { array[$0].floatValue }
            #endif
        case .float32: return array.withUnsafeBufferPointer(ofType: Float.self) { Array($0.prefix(count)) }
        default: return (0..<count).map { array[$0].floatValue }
        }
    }

    // MARK: Recognition (SVTR + CTC)

    private static func recognize(_ image: CGImage, box: CGRect, with models: Recognizer)
        throws -> (text: String, confidence: Float, characters: [CGRect])? {
        let resized = min(recWidth, max(recStride, Int((CGFloat(recHeight) * box.width / box.height).rounded())))
        // PaddleOCR pads the right with zeros after normalization, i.e. mid-gray.
        guard let pixels = rgba(image, width: recWidth, height: recHeight, fill: 0.5,
                                draw: CGRect(x: 0, y: 0, width: resized, height: recHeight), crop: box) else { return nil }
        let input = try MLMultiArray(shape: [1, 3, NSNumber(value: recHeight), NSNumber(value: recWidth)], dataType: .float32)
        let plane = recHeight * recWidth
        input.withUnsafeMutableBufferPointer(ofType: Float.self) { buffer, _ in
            for i in 0..<plane {
                buffer[i] = Float(pixels[i*4 + 2]) / 127.5 - 1
                buffer[plane + i] = Float(pixels[i*4 + 1]) / 127.5 - 1
                buffer[2*plane + i] = Float(pixels[i*4]) / 127.5 - 1
            }
        }
        let output = try models.model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["x": input]))
        guard let logits = output.featureValue(for: "y")?.multiArrayValue else { return nil }
        let steps = logits.shape[1].intValue, classes = logits.shape[2].intValue
        let stepStride = logits.strides[1].intValue, classStride = logits.strides[2].intValue
        let usedSteps = min(steps, Int(ceil(Double(resized) / Double(recStride))) + 1)
        var emitted: [(char: String, start: Int, end: Int, p: Float)] = []
        do {
            let src = floats(logits)
            var previous = 0
            for t in 0..<usedSteps {
                var best = 0
                var bestP = -Float.infinity
                for c in 0..<classes where src[t*stepStride + c*classStride] > bestP { bestP = src[t*stepStride + c*classStride]; best = c }
                if best != 0, best != previous, best < models.alphabet.count {
                    emitted.append((models.alphabet[best], t, t, bestP))
                } else if best != 0, best == previous, !emitted.isEmpty {
                    emitted[emitted.count - 1].end = t
                }
                previous = best
            }
        }
        guard !emitted.isEmpty else { return nil }
        // Each time step covers recStride pixels of the resized line; map back to the source box.
        let toSource = box.width / CGFloat(resized)
        let characters: [CGRect] = emitted.indices.map { i in
            let left = i == 0 ? CGFloat(emitted[i].start) : CGFloat(emitted[i-1].end + emitted[i].start + 1) / 2
            let right = i == emitted.count - 1 ? CGFloat(emitted[i].end + 1)
                : CGFloat(emitted[i].end + emitted[i+1].start + 1) / 2
            let x0 = min(box.width, left * CGFloat(recStride) * toSource)
            let x1 = min(box.width, max(left + 0.5, right) * CGFloat(recStride) * toSource)
            return CGRect(x: box.minX + x0, y: box.minY, width: max(1, x1 - x0), height: box.height)
        }
        let text = emitted.map(\.char).joined()
        // One box per Character, even if a dictionary entry were ever more than one.
        let boxes = text.count == characters.count ? characters : Array(repeating: box, count: text.count)
        return (text, emitted.map(\.p).reduce(0, +) / Float(emitted.count), boxes)
    }
}
