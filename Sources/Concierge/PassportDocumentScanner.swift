import Foundation
import CoreImage
import ImageIO
import Vision

enum SpecimenPassportOCR {
    static func read(_ image: CGImage, orientation: CGImagePropertyOrientation = .up) throws -> PassportMRZ {
        // Fast recognition preserves repeated MRZ filler glyphs on the printed specimens.
        // Retry with the neural recognizer when the first pass cannot validate a record.
        do {
            return try recognize(image, orientation: orientation, level: .fast)
        } catch {
            return try recognize(image, orientation: orientation, level: .accurate)
        }
    }

    private static func recognize(_ image: CGImage, orientation: CGImagePropertyOrientation,
                                  level: VNRequestTextRecognitionLevel) throws -> PassportMRZ {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = level
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: image, orientation: orientation).perform([request])
        let observations = (request.results ?? []).sorted { $0.boundingBox.midY > $1.boundingBox.midY }
        // Vision may return separate words for one printed row. Join only horizontally aligned fragments.
        var rows: [[VNRecognizedTextObservation]] = []
        for item in observations {
            if let previous = rows.last?.first,
               abs(previous.boundingBox.midY - item.boundingBox.midY) < 0.45 * min(previous.boundingBox.height, item.boundingBox.height) {
                rows[rows.count - 1].append(item)
            } else {
                rows.append([item])
            }
        }
        let lines = rows.map { row in
            row.sorted { $0.boundingBox.minX < $1.boundingBox.minX }
                .compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        }
        if let header = observations.first(where: {
            $0.topCandidates(1).first?.string.uppercased().split(whereSeparator: \.isWhitespace)
                == ["SCHWEIZ", "SUISSE", "SVIZZERA", "SVIZRA", "SWITZERLAND"]
        }) {
            return try readEventCard(image, orientation: orientation, header: header.boundingBox)
        }
        return try PassportMRZ.parse(lines: lines)
    }
    // VNDocumentCamera deskews the page. The multilingual masthead supplies both scale and
    // origin so a margin around the scanned card doesn't shift the field rectangles.
    private static func readEventCard(_ image: CGImage, orientation: CGImagePropertyOrientation,
                                      header: CGRect) throws -> PassportMRZ {
        let upright = CIImage(cgImage: image).oriented(orientation)
        guard let page = CIContext().createCGImage(upright, from: upright.extent) else { throw PassportMRZ.ReadError.unreadable }
        let pageWidth = CGFloat(page.width), pageHeight = CGFloat(page.height)
        let width = header.width * pageWidth / 0.91
        let height = width * 644 / 1017
        let x = header.minX * pageWidth - 0.045 * width
        let y = (1 - header.maxY) * pageHeight - 0.037 * height
        func field(_ left: CGFloat, _ top: CGFloat, _ right: CGFloat, _ bottom: CGFloat, cutoff: UInt8) throws -> String {
            let rect = CGRect(x: x + left * width, y: y + top * height, width: (right-left) * width, height: (bottom-top) * height).integral
            guard CGRect(x: 0, y: 0, width: pageWidth, height: pageHeight).contains(rect),
                  let crop = page.cropping(to: rect) else { throw PassportMRZ.ReadError.unreadable }
            // Dark print on the fine security pattern benefits from grayscale thresholding.
            // Add a white margin around the individual line to stabilize Vision's segmentation.
            let w = crop.width + 16, h = crop.height + 16
            guard let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                                          space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
                  let data = context.data?.assumingMemoryBound(to: UInt8.self) else { throw PassportMRZ.ReadError.unreadable }
            context.setFillColor(gray: 1, alpha: 1)
            context.fill(CGRect(x: 0, y: 0, width: w, height: h))
            context.draw(crop, in: CGRect(x: 8, y: 8, width: crop.width, height: crop.height))
            for i in 0..<(w*h) { data[i] = data[i] > cutoff ? 255 : 0 }
            guard let binary = context.makeImage() else { throw PassportMRZ.ReadError.unreadable }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .fast
            request.usesLanguageCorrection = false
            try VNImageRequestHandler(cgImage: binary).perform([request])
            let words = (request.results ?? []).sorted { $0.boundingBox.minX < $1.boundingBox.minX }
            guard !words.isEmpty else { throw PassportMRZ.ReadError.unreadable }
            return try words.map {
                guard let text = $0.topCandidates(1).first, text.confidence >= 0.5 else { throw PassportMRZ.ReadError.unreadable }
                return text.string
            }.joined(separator: " ")
        }
        return try HelblingSpecimen.parse(watermark: field(0.025, 0.904, 0.342, 0.968, cutoff: 150),
                                          surname: field(0.37, 0.495, 0.77, 0.56, cutoff: 105),
                                          givenName: field(0.37, 0.623, 0.77, 0.685, cutoff: 105),
                                          number: field(0.755, 0.12, 0.96, 0.182, cutoff: 105),
                                          birth: field(0.37, 0.898, 0.66, 0.97, cutoff: 110),
                                          expiry: field(0.685, 0.898, 0.94, 0.97, cutoff: 150))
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
