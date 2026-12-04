import Foundation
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
        return try PassportMRZ.parse(lines: lines)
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
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    let result = Result { try SpecimenPassportOCR.read(image, orientation: orientation) }
                    DispatchQueue.main.async {
                        guard let callbacks = self?.callbacks else { return }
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
