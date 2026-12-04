import Foundation
import CoreImage
import ImageIO
import OSLog
import Vision

enum SpecimenPassportOCR {
    private static let log = Logger(subsystem: "ch.maisonlimmat.concierge", category: "specimen-ocr")

    static func read(_ image: CGImage, orientation: CGImagePropertyOrientation = .up) throws -> PassportMRZ {
        try readPage(image, orientation: orientation).record
    }

    /// Carries the verified page orientation and crop through to printed-portrait detection.
    static func readPage(_ image: CGImage, orientation: CGImagePropertyOrientation = .up) throws -> (record: PassportMRZ, page: CIImage) {
        let context = CIContext()
        let upright = CIImage(cgImage: image).oriented(orientation)
        var lastError: Error = PassportMRZ.ReadError.specimenRequired
        // Some document-camera captures describe the page orientation but leave the card sideways.
        for rotation: CGImagePropertyOrientation in [.up, .right, .left, .down] {
            let page = upright.oriented(rotation)
            let observations = try recognize(page, level: .fast)
            if let transform = try cardTransform(observations, page: page.extent) {
                return try verifiedEventCard(page, transform: transform, context: context)
            }
            do { return (try PassportMRZ.parse(lines: rows(observations)), page) }
            catch PassportMRZ.ReadError.invalidDates { throw PassportMRZ.ReadError.invalidDates }
            catch { if rotation == .up { lastError = error } }
        }
        log.notice("Fast read found no verified card masthead or TD3 record")
        // Fast recognition preserves repeated MRZ filler glyphs. Keep the original neural
        // fallback for a text-poor page or a TD3 that failed its checks.
        let observations = try recognize(upright, level: .accurate)
        if let transform = try cardTransform(observations, page: upright.extent) {
            return try verifiedEventCard(upright, transform: transform, context: context)
        }
        do { return (try PassportMRZ.parse(lines: rows(observations)), upright) }
        catch PassportMRZ.ReadError.specimenRequired { throw lastError }
    }

    private static func verifiedEventCard(_ page: CIImage, transform: CGAffineTransform, context: CIContext) throws -> (PassportMRZ, CIImage) {
        let record = try readEventCard(page, transform: transform, context: context)
        let bounds = CGRect(x: 0, y: 0, width: 1017, height: 644)
        let card = page.transformed(by: transform.inverted()).cropped(to: bounds)
        return (record, card)
    }

    private static func recognize(_ page: CIImage, level: VNRequestTextRecognitionLevel) throws -> [VNRecognizedTextObservation] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = level
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(ciImage: page).perform([request])
        return request.results ?? []
    }

    private static func rows(_ observations: [VNRecognizedTextObservation]) -> [String] {
        var rows: [[VNRecognizedTextObservation]] = []
        for item in observations.sorted(by: { $0.boundingBox.midY > $1.boundingBox.midY }) {
            if let previous = rows.last?.first,
               abs(previous.boundingBox.midY - item.boundingBox.midY) < 0.45 * min(previous.boundingBox.height, item.boundingBox.height) {
                rows[rows.count - 1].append(item)
            } else {
                rows.append([item])
            }
        }
        return rows.map { row in
            row.sorted { $0.boundingBox.minX < $1.boundingBox.minX }
                .compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        }
    }

    // Word centers on the generator's 1017 × 644 template, in bottom-left image coordinates.
    // Each anchor can come from a different Vision observation. Dates, names and the
    // document number never participate in template selection.
    private static let masthead: [String: CGPoint] = [
        "SCHWEIZ": CGPoint(x: 127, y: 606), "SUISSE": CGPoint(x: 298, y: 604.5),
        "SVIZZERA": CGPoint(x: 472, y: 603.5), "SVIZRA": CGPoint(x: 646, y: 603),
        "SWITZERLAND": CGPoint(x: 850, y: 602.5)
    ]

    private static func cardTransform(_ observations: [VNRecognizedTextObservation], page: CGRect) throws -> CGAffineTransform? {
        var anchors: [(reference: CGPoint, observed: CGPoint)] = []
        for observation in observations {
            guard let text = observation.topCandidates(1).first else { continue }
            for word in text.string.split(whereSeparator: { !$0.isLetter }) {
                guard let reference = masthead[word.uppercased()],
                      let box = try text.boundingBox(for: word.startIndex..<word.endIndex)?.boundingBox else { continue }
                anchors.append((reference, CGPoint(x: page.minX + box.midX * page.width,
                                                   y: page.minY + box.midY * page.height)))
            }
        }
        guard anchors.count >= 3 else { return nil }
        anchors.sort { $0.reference.x < $1.reference.x }
        guard Set(anchors.map { $0.reference.x }).count == anchors.count else {
            log.notice("Rejected ambiguous card masthead")
            throw PassportMRZ.ReadError.unreadable
        }
        let first = anchors[0], last = anchors[anchors.count - 1]
        let dx = last.reference.x - first.reference.x, dy = last.reference.y - first.reference.y
        let ox = last.observed.x - first.observed.x, oy = last.observed.y - first.observed.y
        let lengthSquared = dx * dx + dy * dy
        let a = (dx * ox + dy * oy) / lengthSquared, b = (dx * oy - dy * ox) / lengthSquared
        guard a > 0, abs(b) < 0.25 * a else { return nil }
        let transform = CGAffineTransform(a: a, b: b, c: -b, d: a,
                                          tx: first.observed.x - a * first.reference.x + b * first.reference.y,
                                          ty: first.observed.y - b * first.reference.x - a * first.reference.y)
        guard anchors.allSatisfy({ anchor in
            let point = anchor.observed.applying(transform.inverted())
            return hypot(point.x - anchor.reference.x, point.y - anchor.reference.y) < 10
        }) else { return nil }
        return transform
    }

    private struct Field {
        let name: String
        let crop: CGRect
        let inkFraction: Double
        var isName: Bool { name == "surname" || name == "givenName" }
        init(_ name: String, _ left: CGFloat, _ top: CGFloat, _ right: CGFloat, _ bottom: CGFloat, _ inkFraction: Double) {
            self.name = name
            crop = CGRect(x: 1017 * left, y: 644 * (1 - bottom), width: 1017 * (right-left), height: 644 * (bottom-top)).integral
            self.inkFraction = inkFraction
        }
    }
    private static let fields = [
        Field("watermark", 0.025, 0.904, 0.342, 0.968, 0.50), Field("surname", 0.37, 0.495, 0.77, 0.56, 0.46),
        Field("givenName", 0.37, 0.623, 0.77, 0.685, 0.46), Field("number", 0.755, 0.12, 0.96, 0.182, 0.47),
        Field("birth", 0.37, 0.898, 0.66, 0.97, 0.48), Field("expiry", 0.685, 0.898, 0.94, 0.97, 0.59)
    ]

    private static func readEventCard(_ page: CIImage, transform: CGAffineTransform, context: CIContext) throws -> PassportMRZ {
        let card = page.transformed(by: transform.inverted())
        let sharpened = card.clampedToExtent().applyingFilter("CIUnsharpMask", parameters: [kCIInputRadiusKey: 3, kCIInputIntensityKey: 2])
        let crops = try fields.map { field -> (original: CGImage, sharpened: CGImage) in
            guard page.extent.contains(field.crop.applying(transform)),
                  let crop = context.createCGImage(card, from: field.crop),
                  let sharp = context.createCGImage(sharpened, from: field.crop) else {
                log.notice("Missing card crop: \(field.name, privacy: .public)")
                throw PassportMRZ.ReadError.unreadable
            }
            return (crop, sharp)
        }
        var lastError: Error = PassportMRZ.ReadError.unreadable
        var attempts: [(sharpen: Bool, adjustment: Double, level: VNRequestTextRecognitionLevel)] = [(false, 0, .fast), (true, -0.10, .fast)]
        #if os(iOS)
        attempts.append((false, 0, .accurate))
        #endif
        for attempt in attempts {
            do {
                let values = try zip(fields, crops).map { field, crop in
                    // Sharpen thin digits and the specimen stamp. It also accents the security
                    // pattern behind the names, so keep the original pixels for those lines.
                    try fieldText(attempt.sharpen && !field.isName ? crop.sharpened : crop.original,
                                  field: field, adjustment: attempt.adjustment, level: attempt.level)
                }
                return try HelblingSpecimen.parse(watermark: values[0], surname: values[1], givenName: values[2],
                                                  number: values[3], birth: values[4], expiry: values[5])
            } catch { lastError = error }
        }
        switch lastError {
        case PassportMRZ.ReadError.specimenRequired: log.notice("Specimen watermark failed validation")
        case PassportMRZ.ReadError.invalidDates: log.notice("Birth or expiry date failed validation")
        default: log.notice("Card fields could not be verified")
        }
        throw lastError
    }

    private static func fieldText(_ crop: CGImage, field: Field, adjustment: Double,
                                  level: VNRequestTextRecognitionLevel) throws -> String {
        let w = crop.width + 16, h = crop.height + 16
        guard let canvas = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                                     space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
              let data = canvas.data?.assumingMemoryBound(to: UInt8.self) else { throw PassportMRZ.ReadError.unreadable }
        canvas.setFillColor(gray: 1, alpha: 1)
        canvas.fill(CGRect(x: 0, y: 0, width: w, height: h))
        canvas.draw(crop, in: CGRect(x: 8, y: 8, width: crop.width, height: crop.height))
        // Estimate ink and paper locally. Both shift with camera exposure and the foil under each line.
        var counts = [Int](repeating: 0, count: 256)
        for y in 8..<(h - 8) {
            for x in 8..<(w - 8) { counts[Int(data[y*w + x])] += 1 }
        }
        func percentile(_ percent: Int) -> Double {
            let target = crop.width * crop.height * percent / 100
            var total = 0
            for (gray, count) in counts.enumerated() {
                total += count
                if total >= target { return Double(gray) }
            }
            return 255
        }
        let ink = percentile(2), paper = percentile(80)
        let threshold = UInt8(ink + (paper - ink) * (field.inkFraction + adjustment))
        for i in 0..<(w*h) { data[i] = data[i] > threshold ? 255 : 0 }
        guard let binary = canvas.makeImage() else { throw PassportMRZ.ReadError.unreadable }
        let words = try recognize(CIImage(cgImage: binary), level: level).sorted { $0.boundingBox.minX < $1.boundingBox.minX }
        let strings = words.compactMap { observation -> String? in
            guard let text = observation.topCandidates(1).first, text.confidence >= 0.5 else { return nil }
            return text.string
        }
        guard !strings.isEmpty, strings.count == words.count else {
            log.notice("Unreadable card field: \(field.name, privacy: .public)")
            throw field.name == "watermark" ? PassportMRZ.ReadError.specimenRequired : .unreadable
        }
        return strings.joined(separator: " ")
    }
}

#if os(iOS)
import AVFoundation
import SwiftUI
import VisionKit

struct PassportDocumentScanner: UIViewControllerRepresentable {
    let onRead: (PassportMRZ) -> Void
    let onCancel: () -> Void
    let onFailure: (String) -> Void
    #if BELLBOT_TEST_GUEST
    var onDiagnosticCapture: ((Bool) -> Void)? = nil

    func diagnosticCapture(enabled: Bool, completion: @escaping (Bool) -> Void) -> Self {
        var scanner = self
        scanner.onDiagnosticCapture = enabled ? completion : nil
        return scanner
    }
    #endif

    func makeUIViewController(context: Context) -> CaptureController {
        let controller = CaptureController()
        controller.callbacks = self
        return controller
    }

    func updateUIViewController(_ controller: CaptureController, context: Context) {
        controller.callbacks = self
    }

    static func dismantleUIViewController(_ controller: CaptureController, coordinator: ()) {
        controller.callbacks = nil
        controller.presentedViewController?.dismiss(animated: false)
    }

    final class CaptureController: UIViewController, VNDocumentCameraViewControllerDelegate {
        fileprivate var callbacks: PassportDocumentScanner?
        private var started = false
        private var processing = false

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard !started else { return }
            started = true
            guard VNDocumentCameraViewController.isSupported else {
                callbacks?.onFailure("Document scanning is unavailable on this device.")
                return
            }
            AVCaptureDevice.requestAccess(for: .video) { [weak self] allowed in
                DispatchQueue.main.async {
                    guard let self, self.callbacks != nil, self.viewIfLoaded?.window != nil else { return }
                    guard allowed else {
                        self.callbacks?.onFailure("Allow camera access in Settings to scan the specimen.")
                        return
                    }
                    let camera = VNDocumentCameraViewController()
                    camera.delegate = self
                    camera.modalPresentationStyle = .fullScreen
                    self.present(camera, animated: true)
                }
            }
        }

        func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
            controller.dismiss(animated: true) { self.callbacks?.onCancel() }
        }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
            controller.dismiss(animated: true) { self.callbacks?.onFailure("The camera could not complete the scan. Please try again.") }
        }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
            guard !processing else { return }
            processing = true
            guard scan.pageCount == 1 else {
                controller.dismiss(animated: true) { self.callbacks?.onFailure("Scan exactly one specimen card and try again.") }
                return
            }
            let page = scan.imageOfPage(at: 0)
            guard let image = page.cgImage else {
                controller.dismiss(animated: true) { self.callbacks?.onFailure("The image was unreadable. Please scan the specimen again.") }
                return
            }
            let orientation = CGImagePropertyOrientation(page.imageOrientation)
            controller.dismiss(animated: true) { [self] in
                self.view.backgroundColor = .systemBackground
                let spinner = UIActivityIndicatorView(style: .large)
                spinner.center = CGPoint(x: self.view.bounds.midX, y: self.view.bounds.midY)
                spinner.accessibilityLabel = "Reading specimen"
                self.view.addSubview(spinner)
                spinner.startAnimating()
                #if BELLBOT_TEST_GUEST
                let shouldSave = self.callbacks?.onDiagnosticCapture != nil
                #endif
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    #if BELLBOT_TEST_GUEST
                    let saved = shouldSave && saveDiagnosticSpecimen(image, orientation: orientation)
                    #endif
                    let result = Result { try SpecimenPassportOCR.read(image, orientation: orientation) }
                    DispatchQueue.main.async {
                        guard let callbacks = self?.callbacks else { return }
                        #if BELLBOT_TEST_GUEST
                        callbacks.onDiagnosticCapture?(saved)
                        #endif
                        switch result {
                        case .success(let record): callbacks.onRead(record)
                        case .failure(PassportMRZ.ReadError.specimenRequired):
                            callbacks.onFailure("Scan a fictional hotel card with the SPECIMEN label visible.")
                        case .failure(PassportMRZ.ReadError.invalidDates):
                            callbacks.onFailure("The specimen dates are invalid or expired.")
                        case .failure:
                            callbacks.onFailure("The printed details could not be verified. Include the entire card and try again.")
                        }
                    }
                }
            }
        }
    }
}

#if BELLBOT_TEST_GUEST
private func saveDiagnosticSpecimen(_ image: CGImage, orientation: CGImagePropertyOrientation) -> Bool {
    let bytes = NSMutableData()
    guard let jpeg = CGImageDestinationCreateWithData(bytes, "public.jpeg" as CFString, 1, nil) else { return false }
    CGImageDestinationAddImage(jpeg, image, [kCGImagePropertyOrientation: orientation.rawValue,
                                             kCGImageDestinationLossyCompressionQuality: 0.96] as CFDictionary)
    guard CGImageDestinationFinalize(jpeg) else { return false }

    let files = FileManager.default
    var temporary = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? files.removeItem(at: temporary) }
    do {
        let documents = try files.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let destination = documents.appendingPathComponent("bellbot-diagnostic-specimen.jpg")
        try (bytes as Data).write(to: temporary, options: .completeFileProtection)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try temporary.setResourceValues(attributes)
        // Rename the protected, backup-excluded inode into Documents atomically.
        return rename(temporary.path, destination.path) == 0
    } catch {
        return false
    }
}
#endif

private extension CGImagePropertyOrientation {
    init(_ orientation: UIImage.Orientation) {
        switch orientation {
        case .up: self = .up
        case .down: self = .down
        case .left: self = .left
        case .right: self = .right
        case .upMirrored: self = .upMirrored
        case .downMirrored: self = .downMirrored
        case .leftMirrored: self = .leftMirrored
        case .rightMirrored: self = .rightMirrored
        @unknown default: self = .up
        }
    }
}
#endif
