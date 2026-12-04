#if os(iOS)
import AVFoundation
import SwiftUI
import Vision
import ImageIO
import UniformTypeIdentifiers

private enum SelfiePhoto {
    enum Failure: LocalizedError {
        case unreadable, noFace, severalFaces, tooFar

        var errorDescription: String? {
            switch self {
            case .unreadable: return "Couldn’t read the selfie. Please take it again."
            case .noFace: return "No face was found. Face the camera in good light and take another selfie."
            case .severalFaces: return "More than one face is visible. Move into the frame alone and try again."
            case .tooFar: return "Move closer so your face fills more of the frame and try again."
            }
        }
    }

    static func prepare(_ data: Data) throws -> Data {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1280
              ] as CFDictionary) else { throw Failure.unreadable }
        let request = VNDetectFaceRectanglesRequest()
        try VNImageRequestHandler(cgImage: image).perform([request])
        guard let faces = request.results, let face = faces.first else { throw Failure.noFace }
        guard faces.count == 1 else { throw Failure.severalFaces }
        guard face.boundingBox.width * CGFloat(image.width) >= 120 else { throw Failure.tooFar }
        // Crop around the detected face in the same aspect ratio as the specimen's portrait frame.
        let width = CGFloat(image.width), height = CGFloat(image.height)
        let bounds = face.boundingBox
        let ratio = CGFloat(330) / 416
        let cropHeight = min(height, width / ratio, max(bounds.height * height * 1.8, bounds.width * width * 1.6 / ratio))
        let cropWidth = cropHeight * ratio
        let x = min(max(0, bounds.midX * width - cropWidth / 2), width - cropWidth)
        let y = min(max(0, (1 - bounds.midY) * height - cropHeight / 2), height - cropHeight)
        guard let portrait = image.cropping(to: CGRect(x: x, y: y, width: cropWidth, height: cropHeight).integral) else {
            throw Failure.unreadable
        }
        for quality in [0.85, 0.65, 0.45] {
            let data = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
            else { throw Failure.unreadable }
            CGImageDestinationAddImage(destination, portrait, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            if CGImageDestinationFinalize(destination), data.length <= 700_000 { return data as Data }
        }
        throw Failure.unreadable
    }
}

struct SelfieCaptureView: UIViewControllerRepresentable {
    let onCapture: (Data, UIImage) -> Void
    let onCancel: () -> Void
    let onFailure: (String) -> Void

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
        fileprivate var callbacks: SelfieCaptureView?
        fileprivate var closed = false
        private let session = AVCaptureSession()
        private static let cameraQueue = DispatchQueue(label: "BellBot.selfie.camera")
        private let output = AVCapturePhotoOutput()
        private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
        private var rotation: AVCaptureDevice.RotationCoordinator?
        private var previewRotation: NSKeyValueObservation?
        private let prompt = UILabel()
        private let shutter = UIButton(type: .system)
        private let review = UIImageView()
        private let retake = UIButton(type: .system)
        private var acceptedPhoto: Data?
        private static let consent = "Center your face in the frame. If you choose Use selfie, BellBot will use your photo on a specimen ID for this check-in, on this iPad."
        private var started = false

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            preview.videoGravity = .resizeAspect
            view.layer.addSublayer(preview)
            review.backgroundColor = .black
            review.contentMode = .scaleAspectFit
            review.isHidden = true
            view.addSubview(review)
            prompt.text = Self.consent
            prompt.numberOfLines = 0
            prompt.textAlignment = .center
            prompt.font = .preferredFont(forTextStyle: .headline)
            prompt.textColor = .white
            prompt.backgroundColor = .black.withAlphaComponent(0.8)
            shutter.configuration = .filled()
            shutter.setTitle("Take selfie", for: .normal)
            shutter.isEnabled = false
            shutter.addTarget(self, action: #selector(capture), for: .touchUpInside)
            let cancel = UIButton(type: .system)
            cancel.configuration = .gray()
            cancel.setTitle("Cancel", for: .normal)
            cancel.addTarget(self, action: #selector(cancelled), for: .touchUpInside)
            retake.configuration = .gray()
            retake.setTitle("Retake", for: .normal)
            retake.addTarget(self, action: #selector(retryPhoto), for: .touchUpInside)
            retake.isHidden = true
            let buttons = UIStackView(arrangedSubviews: [cancel, retake, shutter])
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
                        self.fail("Allow camera access in Settings to take a selfie.")
                        return
                    }
                    self.start()
                }
            }
        }

        private func start() {
            let session = session, output = output
            Self.cameraQueue.async { [self] in
                guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
                    ?? AVCaptureDevice.default(.builtInTrueDepthCamera, for: .video, position: .front),
                      let input = try? AVCaptureDeviceInput(device: camera) else {
                    DispatchQueue.main.async { self.fail("A front camera is required to take a selfie.") }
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
                    DispatchQueue.main.async { self.fail("The front camera cannot take a selfie.") }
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
            review.frame = view.bounds
        }

        private func updatePreviewRotation(_ angle: CGFloat) {
            guard !closed else { return }
            orient(preview.connection, angle: angle, mirrored: true)
        }

        private func orient(_ connection: AVCaptureConnection?, angle: CGFloat, mirrored: Bool = false) {
            guard let connection else { return }
            if connection.isVideoMirroringSupported {
                connection.automaticallyAdjustsVideoMirroring = false
                connection.isVideoMirrored = mirrored
            }
            if connection.isVideoRotationAngleSupported(angle) {
                connection.videoRotationAngle = angle
            }
        }

        @objc private func capture() {
            guard !closed, shutter.isEnabled, let rotation else { return }
            if let acceptedPhoto {
                shutter.isEnabled = false
                retake.isEnabled = false
                prompt.text = "Creating your demo ID…"
                Self.cameraQueue.async {
                    let cardJPEG = try? SelfieSpecimen.render(portraitJPEG: acceptedPhoto)
                    DispatchQueue.main.async {
                        guard !self.closed else { return }
                        guard let cardJPEG, let card = UIImage(data: cardJPEG) else {
                            self.fail("BellBot couldn’t create the specimen. Please take another selfie.")
                            return
                        }
                        self.finish { $0.onCapture(acceptedPhoto, card) }
                    }
                }
                return
            }
            shutter.isEnabled = false
            prompt.text = "Checking the photo…"
            orient(output.connection(with: .video), angle: rotation.videoRotationAngleForHorizonLevelCapture)
            output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
        }

        nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
            guard error == nil, let data = photo.fileDataRepresentation() else {
                DispatchQueue.main.async { self.fail("The camera could not capture the selfie. Please try again.") }
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result { try SelfiePhoto.prepare(data) }
                DispatchQueue.main.async { self.received(result) }
            }
        }

        nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings, error: Error?) {
            if error != nil {
                DispatchQueue.main.async { self.fail("The camera could not finish the capture. Please try again.") }
            }
        }

        private func received(_ result: Result<Data, Error>) {
            guard !closed else { return }
            switch result {
            case .success(let data):
                acceptedPhoto = data
                review.image = UIImage(data: data)
                review.isHidden = false
                retake.isHidden = false
                shutter.setTitle("Use selfie", for: .normal)
                prompt.text = "Use this photo on your local specimen ID?"
            case .failure(let error):
                prompt.text = (error as? SelfiePhoto.Failure)?.errorDescription ?? "Couldn’t read the photo. Face the camera in good light and try again."
            }
            shutter.isEnabled = true
            UIAccessibility.post(notification: .announcement, argument: prompt.text)
        }

        @objc private func retryPhoto() {
            acceptedPhoto = nil
            review.image = nil
            review.isHidden = true
            retake.isHidden = true
            prompt.text = Self.consent
            shutter.setTitle("Take selfie", for: .normal)
        }

        fileprivate func finish(_ deliver: @escaping (SelfieCaptureView) -> Void) {
            guard !closed else { return }
            closed = true
            NotificationCenter.default.removeObserver(self)
            let callback = callbacks, session = session
            callbacks = nil
            previewRotation = nil
            rotation = nil
            acceptedPhoto = nil
            review.image = nil
            shutter.isEnabled = false
            // The next selfie session starts on this queue after teardown. The card can display immediately.
            Self.cameraQueue.async {
                if session.isRunning { session.stopRunning() }
            }
            if let callback { deliver(callback) }
        }

        @objc private func cancelled() { finish { $0.onCancel() } }
        @objc nonisolated private func interrupted() {
            DispatchQueue.main.async { self.fail("The camera was interrupted. Please open the selfie camera again.") }
        }
        private func fail(_ message: String) {
            finish { $0.onFailure(message) }
        }
    }
}
#endif
