import CoreImage
import Foundation
import ImageIO
import Vision
import UniformTypeIdentifiers

enum DocumentPageReader {
    struct Side {
        let record: PassportMRZ?
        let portrait: Data?
        let thumbnail: [UInt8]

        func completed(with other: Side) throws -> (PassportMRZ, Data) {
            // Detect an accidental second capture of the same page after perspective correction.
            let count = thumbnail.count
            guard count > 0, count == other.thumbnail.count else { throw Failure.unreadable }
            let bias = zip(thumbnail, other.thumbnail).reduce(0) { $0 + Int($1.0) - Int($1.1) } / count
            let variation = zip(thumbnail, other.thumbnail).reduce(0) { $0 + abs(Int($1.0) - Int($1.1) - bias) }
            guard variation > 6 * count else { throw Failure.sameSide }
            if let record, let back = other.record, record != back { throw Failure.mismatch }
            guard let verified = record ?? other.record else { throw Failure.missingDetails }
            guard let reference = portrait ?? other.portrait else { throw Failure.missingPortrait }
            return (verified, reference)
        }
    }

    enum Failure: Error { case documentBounds, unreadable, mismatch, sameSide, missingDetails, missingPortrait }

    static func read(_ data: Data) throws -> Side {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let frame = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 3000
              ] as CFDictionary) else { throw Failure.unreadable }
        let rectangles = VNDetectRectanglesRequest()
        rectangles.minimumAspectRatio = 0.42
        rectangles.maximumAspectRatio = 0.93
        rectangles.minimumSize = 0.25
        rectangles.minimumConfidence = 0.75
        rectangles.maximumObservations = 8
        try VNImageRequestHandler(cgImage: frame).perform([rectangles])
        let center = CGPoint(x: 0.5, y: 0.5)
        let candidates = (rectangles.results ?? []).filter { rect in
            let bounds = rect.boundingBox
            return bounds.contains(center) && bounds.width * bounds.height >= 0.12
                && bounds.width * CGFloat(frame.width) > bounds.height * CGFloat(frame.height)
                && bounds.minX > 0.005 && bounds.maxX < 0.995
                && bounds.minY > 0.005 && bounds.maxY < 0.995
        }
        // Favor the card at the center over larger background rectangles (e.g. a window).
        guard let card = candidates.min(by: {
            $0.boundingBox.width * $0.boundingBox.height < $1.boundingBox.width * $1.boundingBox.height
        }) else { throw Failure.documentBounds }

        let input = CIImage(cgImage: frame)
        func point(_ p: CGPoint) -> CIVector {
            CIVector(x: p.x * input.extent.width, y: p.y * input.extent.height)
        }
        let page = input.applyingFilter("CIPerspectiveCorrection", parameters: [
            "inputTopLeft": point(card.topLeft), "inputTopRight": point(card.topRight),
            "inputBottomLeft": point(card.bottomLeft), "inputBottomRight": point(card.bottomRight)
        ])
        guard let pixels = CIContext().createCGImage(page, from: page.extent) else { throw Failure.unreadable }
        let record = try? SpecimenPassportOCR.read(pixels)
        let portrait = try printedPortrait(in: pixels)
        guard let thumb = CGContext(data: nil, width: 24, height: 16, bitsPerComponent: 8, bytesPerRow: 24,
                                    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
              let buffer = thumb.data else { throw Failure.unreadable }
        thumb.interpolationQuality = .high
        thumb.draw(pixels, in: CGRect(x: 0, y: 0, width: 24, height: 16))
        return Side(record: record, portrait: portrait,
                    thumbnail: Array(UnsafeBufferPointer(start: buffer.assumingMemoryBound(to: UInt8.self), count: 24 * 16)))
    }

    private static func printedPortrait(in page: CGImage) throws -> Data? {
        let faces = VNDetectFaceRectanglesRequest()
        let print = VNRecognizeTextRequest()
        print.recognitionLevel = .fast
        try VNImageRequestHandler(cgImage: page).perform([faces, print])
        guard let boxes = faces.results, boxes.count == 1, let face = boxes.first?.boundingBox,
              face.width > 0.045, face.width < 0.52, face.height < 0.88,
              CGRect(x: 0.015, y: 0.015, width: 0.97, height: 0.97).contains(face),
              (print.results ?? []).filter({ !$0.boundingBox.intersects(face) }).count >= 2 else { return nil }
        let padded = face.insetBy(dx: -0.28 * face.width, dy: -0.28 * face.height)
            .intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
        let w = CGFloat(page.width), h = CGFloat(page.height)
        let rect = CGRect(x: padded.minX * w, y: (1 - padded.maxY) * h, width: padded.width * w, height: padded.height * h)
        guard let crop = page.cropping(to: rect.integral) else { return nil }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, crop, [kCGImageDestinationLossyCompressionQuality: 0.94] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? data as Data : nil
    }
}

#if os(iOS)
import AVFoundation
import SwiftUI

struct FrontDocumentCamera: UIViewControllerRepresentable {
    let onRead: (PassportMRZ, Data) -> Void
    let onCancel: () -> Void
    let onFailure: (_ message: String, _ countsAsAttempt: Bool) -> Void

    func makeUIViewController(context: Context) -> CaptureController {
        let controller = CaptureController()
        controller.callbacks = self
        return controller
    }
    func updateUIViewController(_ controller: CaptureController, context: Context) {
        if !controller.closed { controller.callbacks = self }
    }
    static func dismantleUIViewController(_ controller: CaptureController, coordinator: ()) {
        controller.finish { _ in }
    }

    final class CaptureController: UIViewController, AVCapturePhotoCaptureDelegate {
        fileprivate var callbacks: FrontDocumentCamera?
        fileprivate var closed = false
        private let session = AVCaptureSession()
        private let queue = DispatchQueue(label: "BellBot.document.camera")
        private let output = AVCapturePhotoOutput()
        private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
        private var rotation: AVCaptureDevice.RotationCoordinator?
        private var previewRotation: NSKeyValueObservation?
        private let prompt = UILabel()
        private let shutter = UIButton(type: .system)
        private var first: DocumentPageReader.Side?
        private var started = false

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            preview.videoGravity = .resizeAspect
            view.layer.addSublayer(preview)
            prompt.text = "Center the front of your specimen ID or passport photo page. Keep all four edges visible and the text upright."
            prompt.numberOfLines = 0
            prompt.textAlignment = .center
            prompt.font = .preferredFont(forTextStyle: .headline)
            prompt.textColor = .white
            prompt.backgroundColor = .black.withAlphaComponent(0.8)
            shutter.configuration = .filled()
            shutter.setTitle("Capture front", for: .normal)
            shutter.isEnabled = false
            shutter.addTarget(self, action: #selector(capture), for: .touchUpInside)
            let cancel = UIButton(type: .system)
            cancel.configuration = .gray()
            cancel.setTitle("Cancel", for: .normal)
            cancel.addTarget(self, action: #selector(cancelled), for: .touchUpInside)
            let buttons = UIStackView(arrangedSubviews: [cancel, shutter])
            buttons.spacing = 16
            for subview in [prompt, buttons] {
                subview.translatesAutoresizingMaskIntoConstraints = false
                view.addSubview(subview)
            }
            let safe = view.safeAreaLayoutGuide
            NSLayoutConstraint.activate([
                prompt.topAnchor.constraint(equalTo: safe.topAnchor, constant: 16),
                prompt.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 24),
                prompt.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -24),
                buttons.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -16),
                buttons.centerXAnchor.constraint(equalTo: safe.centerXAnchor)
            ])
            NotificationCenter.default.addObserver(self, selector: #selector(cancelled),
                                                   name: UIApplication.didEnterBackgroundNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(interrupted),
                                                   name: AVCaptureSession.wasInterruptedNotification, object: session)
            NotificationCenter.default.addObserver(self, selector: #selector(interrupted),
                                                   name: AVCaptureSession.runtimeErrorNotification, object: session)
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard !started, !closed else { return }
            started = true
            AVCaptureDevice.requestAccess(for: .video) { [weak self] allowed in
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.closed else { return }
                    guard allowed else {
                        self.fail("Allow camera access in Settings to scan the specimen.")
                        return
                    }
                    self.start()
                }
            }
        }

        private func start() {
            let session = session, output = output
            queue.async { [self] in
                guard let camera = AVCaptureDevice.default(.builtInTrueDepthCamera, for: .video, position: .front),
                      let input = try? AVCaptureDeviceInput(device: camera) else {
                    DispatchQueue.main.async { self.fail("A front TrueDepth camera is required to scan the specimen.") }
                    return
                }
                session.beginConfiguration()
                session.sessionPreset = .photo
                guard session.canAddInput(input) else {
                    session.commitConfiguration()
                    DispatchQueue.main.async { self.fail("The front camera is unavailable.") }
                    return
                }
                session.addInput(input)
                guard session.canAddOutput(output) else {
                    session.commitConfiguration()
                    DispatchQueue.main.async { self.fail("The front camera cannot capture a document.") }
                    return
                }
                session.addOutput(output)
                session.commitConfiguration()
                session.startRunning()
                DispatchQueue.main.async { [self] in
                    guard !self.closed else { return }
                    let rotation = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: self.preview)
                    self.rotation = rotation
                    self.previewRotation = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] coordinator, _ in
                        let angle = coordinator.videoRotationAngleForHorizonLevelPreview
                        DispatchQueue.main.async { self?.updatePreviewRotation(angle) }
                    }
                    self.shutter.isEnabled = true
                }
            }
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            preview.frame = view.bounds
        }

        private func updatePreviewRotation(_ angle: CGFloat) {
            guard !closed else { return }
            orient(preview.connection, angle: angle)
        }

        private func orient(_ connection: AVCaptureConnection?, angle: CGFloat) {
            guard let connection else { return }
            if connection.isVideoMirroringSupported {
                connection.automaticallyAdjustsVideoMirroring = false
                connection.isVideoMirrored = false
            }
            if connection.isVideoRotationAngleSupported(angle) {
                connection.videoRotationAngle = angle
            }
        }

        @objc private func capture() {
            guard !closed, shutter.isEnabled, let rotation else { return }
            shutter.isEnabled = false
            prompt.text = "Reading the specimen…"
            orient(output.connection(with: .video), angle: rotation.videoRotationAngleForHorizonLevelCapture)
            output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
        }

        nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
            guard error == nil, let data = photo.fileDataRepresentation() else {
                DispatchQueue.main.async { self.fail("The camera could not capture this page. Please try again.") }
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result { () -> DocumentPageReader.Side in
                    return try DocumentPageReader.read(data)
                }
                DispatchQueue.main.async { self.received(result) }
            }
        }

        nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings, error: Error?) {
            if error != nil {
                DispatchQueue.main.async { self.fail("The camera could not finish the capture. Please try again.") }
            }
        }

        private func received(_ result: Result<DocumentPageReader.Side, Error>) {
            guard !closed else { return }
            switch result {
            case .failure:
                fail("Couldn’t read this side. Center the document against a plain background and leave room around all four edges.", countsAsAttempt: true)
                return
            case .success(let side):
                if let first {
                    do {
                        let (record, portrait) = try first.completed(with: side)
                        finish { $0.onRead(record, portrait) }
                    } catch {
                        let message: String
                        switch error {
                        case DocumentPageReader.Failure.sameSide:
                            message = "Both captures show the same page. Scan the front and back, or two different passport pages."
                        case DocumentPageReader.Failure.mismatch:
                            message = "The printed details differ between captures. Scan both sides of the same specimen."
                        case DocumentPageReader.Failure.missingPortrait:
                            message = "No printed portrait was found. Include the specimen’s photo side."
                        default:
                            message = "The printed details could not be verified. Include the entire specimen and its printed details."
                        }
                        fail(message, countsAsAttempt: true)
                    }
                    return
                }
                first = side
                prompt.text = "Turn the same ID over, or show the adjacent passport page. Center all four edges, then capture."
                shutter.setTitle("Capture other side", for: .normal)
            }
            shutter.isEnabled = true
        }

        fileprivate func finish(_ deliver: @escaping (FrontDocumentCamera) -> Void) {
            guard !closed else { return }
            closed = true
            NotificationCenter.default.removeObserver(self)
            let callback = callbacks, session = session
            callbacks = nil
            previewRotation = nil
            rotation = nil
            first = nil
            shutter.isEnabled = false
            queue.async {
                if session.isRunning { session.stopRunning() }
                DispatchQueue.main.async { if let callback { deliver(callback) } }
            }
        }

        @objc private func cancelled() { finish { $0.onCancel() } }
        @objc nonisolated private func interrupted() {
            DispatchQueue.main.async { self.fail("The camera was interrupted. Please scan the specimen again.") }
        }
        private func fail(_ message: String, countsAsAttempt: Bool = false) {
            finish { $0.onFailure(message, countsAsAttempt) }
        }
    }
}
#endif
