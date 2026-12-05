import CoreImage
import Foundation
import ImageIO
import OSLog
import UniformTypeIdentifiers

/// Points are normalized to the image and start at its bottom-left corner. Corners come from the
/// open DocAligner model in OpenVision, read on this device.
struct DocumentFrame {
    enum Fit { case clipped, small, ready }
    let corners: [CGPoint]
    let bounds: CGRect
    let fit: Fit
    private let score: CGFloat

    /// Top-left, top-right, bottom-right, bottom-left.
    private init?(_ points: [CGPoint], size: CGSize) {
        func length(_ a: CGPoint, _ b: CGPoint) -> CGFloat {
            hypot((a.x - b.x) * size.width, (a.y - b.y) * size.height)
        }
        let width = length(points[0], points[1]) + length(points[2], points[3])
        let height = length(points[0], points[3]) + length(points[1], points[2])
        let aspect = min(width, height) / max(width, height)
        guard (0.43...0.92).contains(aspect) else { return nil }
        let xs = points.map(\.x), ys = points.map(\.y)
        bounds = CGRect(x: xs.min()!, y: ys.min()!, width: xs.max()! - xs.min()!, height: ys.max()! - ys.min()!)
        let area = abs((points[2].x - points[0].x) * (points[3].y - points[1].y)
                     - (points[2].y - points[0].y) * (points[3].x - points[1].x)) / 2
        guard area > 0.028 else { return nil }
        corners = points
        if !CGRect(x: 0.004, y: 0.004, width: 0.992, height: 0.992).contains(bounds) { fit = .clipped }
        // DocAligner's outline hugs the card edge (no shadow), so a readable card measures a little smaller.
        else { fit = area < 0.075 ? .small : .ready }
        // Centering helps choose between objects. An ID at the edge of the guide is still readable.
        score = min(area, 0.55) - 0.65 * abs(aspect - 0.65) - 0.15 * hypot(bounds.midX - 0.5, bounds.midY - 0.5)
    }

    /// A card with a corner outside the picture: its outline runs to the image edge.
    private init(clipped points: [CGPoint]) {
        let xs = points.map(\.x), ys = points.map(\.y)
        let box = CGRect(x: xs.min()!, y: ys.min()!, width: xs.max()! - xs.min()!, height: ys.max()! - ys.min()!)
        bounds = box
        corners = [CGPoint(x: box.minX, y: box.maxY), CGPoint(x: box.maxX, y: box.maxY),
                   CGPoint(x: box.maxX, y: box.minY), CGPoint(x: box.minX, y: box.minY)]
        fit = .clipped
        score = -1
    }

    /// DocAligner finds at most one card per picture. Still photos and preview frames use the same model.
    static func find(in image: CGImage) throws -> [DocumentFrame] {
        let size = CGSize(width: image.width, height: image.height)
        let detection = try OpenVision.documentCorners(in: image)
        if let corners = detection.complete {
            // Second candidate: the same outline with a 3% margin, so print at the card's edge is not cut.
            let cx = corners.map(\.x).reduce(0, +) / 4, cy = corners.map(\.y).reduce(0, +) / 4
            let padded = corners.map { CGPoint(x: min(1, max(0, cx + ($0.x - cx) * 1.03)), y: min(1, max(0, cy + ($0.y - cy) * 1.03))) }
            return [DocumentFrame(corners, size: size), DocumentFrame(padded, size: size)].compactMap { $0 }
        }
        let found = detection.corners.compactMap { $0 }
        return found.count >= 2 ? [DocumentFrame(clipped: found)] : []
    }

    func corrected(_ image: CIImage) -> CIImage {
        let points = corners.map { CIVector(x: $0.x * image.extent.width, y: $0.y * image.extent.height) }
        return image.applyingFilter("CIPerspectiveCorrection", parameters: [
            "inputTopLeft": points[0], "inputTopRight": points[1],
            "inputBottomRight": points[2], "inputBottomLeft": points[3]
        ])
    }

    func isSteady(relativeTo anchor: DocumentFrame) -> Bool {
        zip(corners, anchor.corners).allSatisfy { current, previous in
            abs(current.x - previous.x) <= anchor.bounds.width * 0.06 &&
            abs(current.y - previous.y) <= anchor.bounds.height * 0.06
        }
    }
}

enum DocumentPageReader {
    struct PhotoSide {
        let record: PassportMRZ
        let portrait: Data
    }

    enum Progress { case readingText, checkingPortrait }
    enum Failure: Error { case documentBounds, tooSmall, unreadable, missingPortrait }
    private static let log = Logger(subsystem: "ch.maisonlimmat.concierge", category: "specimen-ocr")

    /// `requiresPortrait: false` reads the printed fields only (the test-fixture scanner); the
    /// returned portrait is then empty.
    static func read(_ data: Data, requiresPortrait: Bool = true, progress: (Progress) -> Void = { _ in }) throws -> PhotoSide {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let frame = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 3000
              ] as CFDictionary) else { throw Failure.unreadable }
        let candidates = try DocumentFrame.find(in: frame)
        let cards = candidates.filter { $0.fit == .ready }
        guard !cards.isEmpty else {
            log.notice("Photo side: no complete readable-size outline")
            throw candidates.first?.fit == .small ? Failure.tooSmall : .documentBounds
        }
        let context = CIContext()
        let image = CIImage(cgImage: frame)
        var firstError: Error?
        progress(.readingText)
        for card in cards.prefix(3) {
            let crop = card.corrected(image)
            guard let pixels = context.createCGImage(crop, from: crop.extent) else { continue }
            let read: (record: PassportMRZ, page: CIImage)
            do { read = try SpecimenPassportOCR.readPage(pixels) }
            catch PassportMRZ.ReadError.invalidDates { throw PassportMRZ.ReadError.invalidDates }
            catch {
                if firstError == nil { firstError = error }
                continue
            }

            guard requiresPortrait else { return PhotoSide(record: read.record, portrait: Data()) }
            // The OCR crop also bounds the portrait. Never borrow a face from a second object.
            progress(.checkingPortrait)
            log.notice("Photo side: printed fields read")
            guard let upright = context.createCGImage(read.page, from: read.page.extent),
                  let portrait = try printedPortrait(in: upright) else { throw Failure.missingPortrait }
            log.notice("Photo side: printed portrait found")
            return PhotoSide(record: read.record, portrait: portrait)
        }
        throw firstError ?? Failure.unreadable
    }

    private static func printedPortrait(in page: CGImage) throws -> Data? {
        let faces = try OpenVision.faces(in: page)
        let print = try PaddleTextReader.textBoxes(page)
        // Swiss-style cards repeat the portrait as a small ghost image: take the main face when every other is much smaller.
        let boxes = faces.sorted { $0.boundingBox.width > $1.boundingBox.width }
        guard let main = boxes.first, boxes.dropFirst().allSatisfy({ $0.boundingBox.width < 0.6 * main.boundingBox.width }),
              let face = Optional(main.boundingBox),
              face.width > 0.045, face.width < 0.52, face.height < 0.88,
              CGRect(x: 0.015, y: 0.015, width: 0.97, height: 0.97).contains(face),
              print.filter({ !$0.intersects(face) }).count >= 2 else { return nil }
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

/// Preview frames yield an outline and a print-presence hint. OCR runs on the shutter photo.
private final class DocumentGuideFrames: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    let queue = DispatchQueue(label: "BellBot.document.guide", qos: .userInitiated)
    private let report: @MainActor (DocumentFrame?, CGSize, Bool?) -> Void
    private var lastAnalysis = -Double.infinity

    init(report: @escaping @MainActor (DocumentFrame?, CGSize, Bool?) -> Void) { self.report = report }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastAnalysis >= 0.35, let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        lastAnalysis = now
        let size = CGSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
        guard let image = OpenVision.image(buffer) else { return }
        let frame = try? DocumentFrame.find(in: image).first
        var printVisible: Bool?
        if let frame, frame.fit == .ready {
            // PaddleOCR's detector on the card's own crop: two or more lines of print.
            let w = CGFloat(image.width), h = CGFloat(image.height)
            let crop = CGRect(x: frame.bounds.minX * w, y: (1 - frame.bounds.maxY) * h,
                              width: frame.bounds.width * w, height: frame.bounds.height * h).integral
            if let card = image.cropping(to: crop), let lines = try? PaddleTextReader.textBoxes(card) {
                printVisible = lines.count >= 2
            }
        }
        DispatchQueue.main.async { [report, printVisible] in report(frame, size, printVisible) }
    }
}

struct FrontDocumentCamera: UIViewControllerRepresentable {
    let onRead: (PassportMRZ, Data) -> Void
    let onCancel: () -> Void
    let onFailure: (_ message: String, _ countsAsAttempt: Bool) -> Void
    var onPrompt: ((String) -> Void)? = nil
    /// Take the photo by itself once the edge guide reports a steady, readable card (voice check-in).
    var autoCapture = false
    /// The test-fixture scanner checks the printed fields without a printed portrait.
    var requiresPortrait = true
    /// The captured photo, before it is read (diagnostic saves in test builds).
    var onPhoto: ((Data) -> Void)? = nil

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
        private let guideOutput = AVCaptureVideoDataOutput()
        private lazy var guideFrames = DocumentGuideFrames { [weak self] frame, size, printVisible in
            self?.updateFraming(frame, size: size, printVisible: printVisible)
        }
        private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
        private var rotation: AVCaptureDevice.RotationCoordinator?
        private var previewRotation: NSKeyValueObservation?
        private let cameraArea = UIView()
        private let guide = CAShapeLayer()
        private let step = UILabel()
        private let prompt = UILabel()
        private let detail = UILabel()
        private let shutter = UIButton(type: .system)
        private let flip = UIButton(type: .system)
        private var position: AVCaptureDevice.Position = .front
        private var cameraInput: AVCaptureDeviceInput?
        private let focusMarker = CAShapeLayer()
        private var outline: DocumentFrame?
        private var frameSize: CGSize = .zero
        private var reading = false
        private var lastFit: DocumentFrame.Fit?
        private var lastPrintVisible: Bool?
        private var consistentFrames = 0
        private var steadyAnchor: DocumentFrame?
        private var steadyFrames = 0
        private var readyToCapture: Bool { steadyFrames >= 3 }
        private var lastAnnouncement = -Double.infinity
        private var pendingAnnouncement: Task<Void, Never>?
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
            focusMarker.fillColor = UIColor.clear.cgColor
            focusMarker.strokeColor = UIColor.systemYellow.cgColor
            focusMarker.lineWidth = 2
            focusMarker.opacity = 0
            cameraArea.layer.addSublayer(focusMarker)
            cameraArea.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapToFocus(_:))))
            cameraArea.isAccessibilityElement = true
            cameraArea.accessibilityLabel = "Camera view"
            cameraArea.accessibilityHint = "Tap to focus on that spot."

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
            var flipStyle = UIButton.Configuration.filled()
            flipStyle.baseBackgroundColor = UIColor.white.withAlphaComponent(0.2)
            flipStyle.baseForegroundColor = .white
            flipStyle.cornerStyle = .capsule
            flipStyle.image = UIImage(systemName: "arrow.triangle.2.circlepath.camera")
            flipStyle.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 24, weight: .semibold)
            flipStyle.contentInsets = .zero
            flip.configuration = flipStyle
            flip.setContentCompressionResistancePriority(.required, for: .horizontal)
            flip.setContentCompressionResistancePriority(.required, for: .vertical)
            flip.isEnabled = false
            flip.accessibilityLabel = "Switch between the front and back camera"
            flip.addTarget(self, action: #selector(flipCamera), for: .touchUpInside)
            let buttons = UIStackView(arrangedSubviews: [cancel, shutter, flip])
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
                flip.heightAnchor.constraint(equalToConstant: 64),
                flip.widthAnchor.constraint(equalToConstant: 64),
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
            step.text = "Photo side only"
            shutter.configuration?.title = "Capture photo side"
            showPrompt("Show the photo side of your ID.", detail: "For a passport, show the photo page. Keep all four corners in view.", speak: true)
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
            let session = session, output = output, guideOutput = guideOutput, guideFrames = guideFrames
            queue.async { [self] in
                guard let camera = Self.camera(at: .front),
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
                self.cameraInput = input
                guard session.canAddOutput(output) else {
                    session.commitConfiguration()
                    DispatchQueue.main.async { self.fail("The front camera cannot capture a document.") }
                    return
                }
                session.addOutput(output)
                if session.canAddOutput(guideOutput) {
                    guideOutput.alwaysDiscardsLateVideoFrames = true
                    session.addOutput(guideOutput)
                    guideOutput.setSampleBufferDelegate(guideFrames, queue: guideFrames.queue)
                }
                session.commitConfiguration()
                session.startRunning()
                DispatchQueue.main.async { [self] in
                    guard !self.closed else { return }
                    self.follow(camera)
                    self.shutter.isEnabled = true
                    self.flip.isEnabled = Self.camera(at: .back) != nil
                }
            }
        }

        private nonisolated static func camera(at position: AVCaptureDevice.Position) -> AVCaptureDevice? {
            position == .front
                ? AVCaptureDevice.default(.builtInTrueDepthCamera, for: .video, position: .front)
                    ?? AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
                : AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
        }

        private func follow(_ camera: AVCaptureDevice) {
            previewRotation = nil
            let rotation = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: preview)
            self.rotation = rotation
            previewRotation = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] coordinator, _ in
                let angle = coordinator.videoRotationAngleForHorizonLevelPreview
                DispatchQueue.main.async { self?.updatePreviewRotation(angle) }
            }
        }

        @objc private func tapToFocus(_ tap: UITapGestureRecognizer) {
            guard !closed, !reading, let device = cameraInput?.device else { return }
            let point = tap.location(in: cameraArea)
            guard preview.frame.contains(point) else { return }
            let devicePoint = preview.captureDevicePointConverted(fromLayerPoint: point)
            showFocusMarker(at: point)
            queue.async {
                guard (try? device.lockForConfiguration()) != nil else { return }
                defer { device.unlockForConfiguration() }
                if device.isFocusPointOfInterestSupported {
                    device.focusPointOfInterest = devicePoint
                    device.focusMode = device.isFocusModeSupported(.continuousAutoFocus) ? .continuousAutoFocus : .autoFocus
                }
                if device.isExposurePointOfInterestSupported {
                    device.exposurePointOfInterest = devicePoint
                    if device.isExposureModeSupported(.continuousAutoExposure) { device.exposureMode = .continuousAutoExposure }
                }
                device.isSubjectAreaChangeMonitoringEnabled = false
            }
        }

        private func showFocusMarker(at point: CGPoint) {
            let side: CGFloat = 80
            focusMarker.removeAllAnimations()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            focusMarker.frame = CGRect(x: point.x - side / 2, y: point.y - side / 2, width: side, height: side)
            focusMarker.path = UIBezierPath(roundedRect: focusMarker.bounds, cornerRadius: 6).cgPath
            focusMarker.opacity = 0
            CATransaction.commit()
            let scale = CABasicAnimation(keyPath: "transform.scale")
            scale.fromValue = 1.4
            scale.toValue = 1
            scale.duration = 0.25
            let fade = CAKeyframeAnimation(keyPath: "opacity")
            fade.values = [1, 1, 0]
            fade.keyTimes = [0, 0.7, 1]
            fade.duration = 1.2
            focusMarker.add(scale, forKey: "scale")
            focusMarker.add(fade, forKey: "fade")
        }

        @objc private func flipCamera() {
            guard !closed, !reading, flip.isEnabled else { return }
            let next: AVCaptureDevice.Position = position == .front ? .back : .front
            guard let camera = Self.camera(at: next) else { return }
            flip.isEnabled = false
            shutter.isEnabled = false
            let session = session
            queue.async { [self] in
                guard let input = try? AVCaptureDeviceInput(device: camera) else {
                    DispatchQueue.main.async { self.flip.isEnabled = true; self.shutter.isEnabled = true }
                    return
                }
                session.beginConfiguration()
                if let old = self.cameraInput { session.removeInput(old) }
                var switched = false
                if session.canAddInput(input) {
                    session.addInput(input)
                    self.cameraInput = input
                    switched = true
                } else if let old = self.cameraInput, session.canAddInput(old) {
                    session.addInput(old)
                }
                session.commitConfiguration()
                DispatchQueue.main.async { [self] in
                    guard !self.closed else { return }
                    if switched {
                        self.position = next
                        self.follow(camera)
                        self.showPrompt(next == .back ? "Using the back camera." : "Using the front camera.",
                                        detail: "Show the photo side of your ID. Keep all four corners in view.")
                    }
                    self.flip.isEnabled = true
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
            guide.frame = bounds
            if let outline, frameSize.width > 0 {
                let video = AVMakeRect(aspectRatio: frameSize, insideRect: bounds)
                let path = UIBezierPath()
                for (index, corner) in outline.corners.enumerated() {
                    let point = CGPoint(x: video.minX + corner.x * video.width, y: video.maxY - corner.y * video.height)
                    if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
                }
                path.close()
                guide.path = path.cgPath
                guide.strokeColor = (readyToCapture ? UIColor.systemMint : .systemYellow).cgColor
                return
            }
            guide.strokeColor = UIColor.white.cgColor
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
            guide.path = path.cgPath
        }

        private func updateFraming(_ frame: DocumentFrame?, size: CGSize, printVisible: Bool?) {
            guard !closed, !reading, rotation != nil else { return }
            if let frame, frame.fit == .ready, printVisible == true {
                if let anchor = steadyAnchor, frame.isSteady(relativeTo: anchor) {
                    steadyFrames = min(steadyFrames + 1, 3)
                } else {
                    steadyAnchor = frame
                    steadyFrames = 1
                }
            } else {
                steadyAnchor = nil
                steadyFrames = 0
            }
            outline = frame
            frameSize = size
            drawGuide()
            if frame?.fit == lastFit && printVisible == lastPrintVisible { consistentFrames += 1 }
            else {
                lastFit = frame?.fit
                lastPrintVisible = printVisible
                consistentFrames = 1
            }
            guard consistentFrames >= 2 else { return }
            switch frame?.fit {
            case .none:
                showPrompt("Show all four corners.", detail: "Hold the photo side against a plain background inside the guide.", speak: true)
            case .small:
                showPrompt("Move the ID closer.", detail: "Fill more of the frame so I can read the print.", speak: true)
            case .clipped:
                showPrompt("Move the ID back a little.", detail: "Leave a little space around all four edges.", speak: true)
            case .ready:
                if printVisible == false {
                    showPrompt("Tilt the ID so the print is clear.", detail: "I found the edges. Face the photo side toward the camera and angle it away from glare.", speak: true)
                } else if readyToCapture, callbacks?.autoCapture == true, shutter.isEnabled {
                    capture()
                } else if readyToCapture {
                    showPrompt("Ready. Tap Capture photo side.", detail: "I can see the edges and the print. Keep the ID here until you tap.", speak: true)
                } else if printVisible == true {
                    showPrompt("Hold the ID still.", detail: "I can see the print. Keep the corners in the same place for a moment.", speak: true)
                } else {
                    showPrompt("Edges found. Check the print.", detail: "If the portrait and print look clear, tap Capture photo side.", speak: true)
                }
            }
        }

        private func showPrompt(_ text: String, detail explanation: String, speak: Bool = false) {
            guard prompt.text != text else { return }
            prompt.text = text
            detail.text = explanation
            pendingAnnouncement?.cancel()
            guard speak || UIAccessibility.isVoiceOverRunning else { return }
            // A cue that stabilizes during the quiet interval still gets spoken. Superseded cues never queue up.
            let delay = max(0, 3 - (ProcessInfo.processInfo.systemUptime - lastAnnouncement))
            pendingAnnouncement = Task { @MainActor [weak self] in
                if delay > 0 {
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                }
                guard let self, !Task.isCancelled, !closed else { return }
                lastAnnouncement = ProcessInfo.processInfo.systemUptime
                if UIAccessibility.isVoiceOverRunning {
                    UIAccessibility.post(notification: .announcement, argument: text)
                } else if speak {
                    callbacks?.onPrompt?(text)
                }
            }
        }

        private func updatePreviewRotation(_ angle: CGFloat) {
            guard !closed else { return }
            orient(preview.connection, angle: angle)
            orient(guideOutput.connection(with: .video), angle: angle)
            outline = nil
            steadyAnchor = nil
            steadyFrames = 0
            consistentFrames = 0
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
            guard !closed, !reading, shutter.isEnabled, let rotation else { return }
            reading = true
            shutter.isEnabled = false
            flip.isEnabled = false
            shutter.configuration?.showsActivityIndicator = true
            shutter.configuration?.title = "Checking photo"
            guideOutput.setSampleBufferDelegate(nil, queue: nil)
            showPrompt("Taking the photo…", detail: "Hold the ID still.")
            orient(output.connection(with: .video), angle: rotation.videoRotationAngleForHorizonLevelCapture)
            output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
        }

        nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
            guard error == nil, let data = photo.fileDataRepresentation() else {
                DispatchQueue.main.async { self.fail("The camera could not capture this page. Please try again.") }
                return
            }
            DispatchQueue.main.async {
                guard !self.closed else { return }
                self.showPrompt("Photo taken. You can lower your ID.", detail: "Looking for the four edges in your photo.", speak: true)
            }
            let callbacks = Thread.isMainThread ? MainActor.assumeIsolated { self.callbacks } : DispatchQueue.main.sync { self.callbacks }
            callbacks?.onPhoto?(data)
            let requiresPortrait = callbacks?.requiresPortrait ?? true
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result {
                    try DocumentPageReader.read(data, requiresPortrait: requiresPortrait) { progress in
                        DispatchQueue.main.async {
                            guard !self.closed else { return }
                            switch progress {
                            case .readingText:
                                self.showPrompt("Reading the print. You can lower your ID.", detail: "PaddleOCR is reading the captured photo on this iPad.", speak: true)
                            case .checkingPortrait:
                                self.showPrompt("Text read. Checking the portrait.", detail: "You can put your ID down.", speak: true)
                            }
                        }
                    }
                }
                DispatchQueue.main.async { self.received(result) }
            }
        }

        nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings, error: Error?) {
            if error != nil {
                DispatchQueue.main.async { self.fail("The camera could not finish the capture. Please try again.") }
            }
        }

        private func received(_ result: Result<DocumentPageReader.PhotoSide, Error>) {
            guard !closed else { return }
            switch result {
            case .success(let side):
                finish { $0.onRead(side.record, side.portrait) }
            case .failure(let error):
                let message: String
                switch error {
                case DocumentPageReader.Failure.documentBounds:
                    message = "I couldn’t find all four edges. Place the photo side against a plain background and leave space around it."
                case DocumentPageReader.Failure.tooSmall:
                    message = "The ID was too small to read. Move it closer and keep all four corners visible."
                case DocumentPageReader.Failure.missingPortrait:
                    message = "I read the text but couldn’t find the printed portrait. Show the photo side and tilt it away from glare."
                case PassportMRZ.ReadError.specimenRequired:
                    message = "I couldn’t read the SPECIMEN marking. Show the photo side of your hotel demo ID with the marking visible."
                case PassportMRZ.ReadError.invalidDates:
                    message = "The dates on this specimen are invalid or expired. Use a current hotel demo ID."
                default:
                    message = "I couldn’t read the printed details. Hold the photo side steady in even light and try again."
                }
                fail(message, countsAsAttempt: true)
            }
        }

        fileprivate func finish(_ deliver: @escaping (FrontDocumentCamera) -> Void) {
            guard !closed else { return }
            closed = true
            pendingAnnouncement?.cancel()
            NotificationCenter.default.removeObserver(self)
            let callback = callbacks, session = session
            callbacks = nil
            previewRotation = nil
            rotation = nil
            guideOutput.setSampleBufferDelegate(nil, queue: nil)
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
