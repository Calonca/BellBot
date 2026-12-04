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
    var onPrompt: ((String) -> Void)? = nil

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
        private let cameraArea = UIView()
        private let guide = CAShapeLayer()
        private let step = UILabel()
        private let prompt = UILabel()
        private let detail = UILabel()
        private let shutter = UIButton(type: .system)
        private var first: DocumentPageReader.Side?
        private var started = false

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            preview.videoGravity = .resizeAspect
            cameraArea.layer.addSublayer(preview)
            guide.fillColor = UIColor.clear.cgColor
            guide.strokeColor = UIColor.white.cgColor
            guide.lineWidth = 4
            guide.lineCap = .round
            guide.lineJoin = .round
            guide.shadowColor = UIColor.black.cgColor
            guide.shadowOpacity = 0.8
            guide.shadowRadius = 2
            guide.shadowOffset = .zero
            cameraArea.layer.addSublayer(guide)

            step.font = .preferredFont(forTextStyle: .subheadline)
            step.textColor = .lightGray
            prompt.font = .preferredFont(forTextStyle: .title1)
            prompt.textColor = .white
            prompt.accessibilityTraits.insert(.header)
            detail.font = .preferredFont(forTextStyle: .body)
            detail.textColor = .white
            for label in [step, prompt, detail] {
                label.adjustsFontForContentSizeCategory = true
                label.numberOfLines = 0
                label.textAlignment = .center
            }
            let instructions = UIStackView(arrangedSubviews: [step, prompt, detail])
            instructions.axis = .vertical
            instructions.spacing = 4

            var captureStyle = UIButton.Configuration.filled()
            captureStyle.baseBackgroundColor = .white
            captureStyle.baseForegroundColor = .black
            captureStyle.cornerStyle = .capsule
            captureStyle.image = UIImage(systemName: "camera.fill")
            captureStyle.imagePadding = 10
            captureStyle.contentInsets = .init(top: 14, leading: 24, bottom: 14, trailing: 24)
            shutter.configuration = captureStyle
            shutter.isEnabled = false
            shutter.addTarget(self, action: #selector(capture), for: .touchUpInside)
            let cancel = UIButton(type: .system)
            cancel.configuration = .plain()
            cancel.tintColor = .white
            cancel.setTitle("Cancel", for: .normal)
            cancel.addTarget(self, action: #selector(cancelled), for: .touchUpInside)
            let buttons = UIStackView(arrangedSubviews: [cancel, shutter])
            buttons.alignment = .center
            buttons.spacing = 20
            for subview in [instructions, cameraArea, buttons] {
                subview.translatesAutoresizingMaskIntoConstraints = false
                view.addSubview(subview)
            }
            let safe = view.safeAreaLayoutGuide
            NSLayoutConstraint.activate([
                shutter.heightAnchor.constraint(greaterThanOrEqualToConstant: 64),
                shutter.widthAnchor.constraint(greaterThanOrEqualToConstant: 64),
                cancel.heightAnchor.constraint(greaterThanOrEqualToConstant: 56),
                cancel.widthAnchor.constraint(greaterThanOrEqualToConstant: 56),
                instructions.topAnchor.constraint(equalTo: safe.topAnchor, constant: 12),
                instructions.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 20),
                instructions.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -20),
                cameraArea.topAnchor.constraint(equalTo: instructions.bottomAnchor, constant: 12),
                cameraArea.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
                cameraArea.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
                cameraArea.bottomAnchor.constraint(equalTo: buttons.topAnchor, constant: -12),
                buttons.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -12),
                buttons.centerXAnchor.constraint(equalTo: safe.centerXAnchor)
            ])
            showCaptureInstructions()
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
            preview.frame = cameraArea.bounds
            drawGuide()
        }

        private func drawGuide() {
            let bounds = cameraArea.bounds
            guard !bounds.isEmpty else { return }
            // Fit the brackets inside both the preview and its letterboxed video.
            let video = preview.layerRectConverted(fromMetadataOutputRect: CGRect(x: 0, y: 0, width: 1, height: 1))
            let visible = video.isEmpty ? bounds : bounds.intersection(video)
            guard !visible.isEmpty else { return }
            let width = min(visible.width * 0.78, visible.height * 0.78 * 1.5)
            let height = width / 1.5
            let rect = CGRect(x: visible.midX - width / 2, y: visible.midY - height / 2, width: width, height: height)
            let arm = min(32, height / 5)
            let path = UIBezierPath()
            for xSign: CGFloat in [-1, 1] {
                for ySign: CGFloat in [-1, 1] {
                    let x = rect.midX + xSign * width / 2
                    let y = rect.midY + ySign * height / 2
                    path.move(to: CGPoint(x: x - xSign * arm, y: y))
                    path.addLine(to: CGPoint(x: x, y: y))
                    path.addLine(to: CGPoint(x: x, y: y - ySign * arm))
                }
            }
            guide.frame = bounds
            guide.path = path.cgPath
        }

        private func showCaptureInstructions() {
            let front = first == nil
            step.text = front ? "Photo 1 of 2" : "Photo 2 of 2"
            prompt.text = front ? "Hold the photo side up to the camera." : "Turn your ID over."
            detail.text = front
                ? "For a passport, show the photo page. Keep all four corners inside the guides."
                : "For a passport, show the facing page. Keep all four corners inside the guides."
            shutter.configuration?.title = front ? "Capture photo side" : "Capture other side"
            if let text = prompt.text, !UIAccessibility.isVoiceOverRunning { callbacks?.onPrompt?(text) }
        }

        private func updatePreviewRotation(_ angle: CGFloat) {
            guard !closed else { return }
            orient(preview.connection, angle: angle)
            drawGuide()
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
            prompt.text = "Reading this side…"
            detail.text = nil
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
                showCaptureInstructions()
                UIAccessibility.post(notification: .screenChanged, argument: prompt)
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
