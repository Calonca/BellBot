import ARKit
import CoreImage
import ImageIO
import SwiftUI
import UIKit

@MainActor
final class ScanPreviewFeed {
    fileprivate weak var view: ScanCameraView?

    func update(frame: ARFrame, face: ARFaceAnchor?) {
        view?.display(frame: frame, faces: face.map { [$0] } ?? [])
    }

    func update(frame: ARFrame, faces: [ARFaceAnchor]) {
        view?.display(frame: frame, faces: faces)
    }

    func clear() {
        view?.clear()
    }

    // Map the same AR anchor back to the unrotated RGB buffer used by Vision.
    func projection(frame: ARFrame, face: ARFaceAnchor) -> (orientation: CGImagePropertyOrientation, center: CGPoint)? {
        guard let view, let interface = view.window?.windowScene?.interfaceOrientation,
              interface != .unknown, view.bounds.width > 0, view.bounds.height > 0 else { return nil }
        let size = view.bounds.size
        let display = frame.displayTransform(for: interface, viewportSize: size)
        let point = face.transform.columns.3
        let screen = frame.camera.projectPoint(SIMD3(point.x, point.y, point.z), orientation: interface, viewportSize: size)
        let center = CGPoint(x: screen.x / size.width, y: screen.y / size.height).applying(display.inverted())
        let mirrored = display.a * display.d - display.b * display.c < 0
        let x = mirrored ? -display.a : display.a
        let orientation: CGImagePropertyOrientation
        if abs(x) > abs(display.b) { orientation = x > 0 ? .up : .down }
        else { orientation = display.b > 0 ? .right : .left }
        return (orientation, center)
    }
}

struct ScanPreview: UIViewRepresentable {
    let feed: ScanPreviewFeed
    var showsDetectionBoxes = false

    func makeUIView(context: Context) -> ScanCameraView {
        let view = ScanCameraView()
        view.showsDetectionBoxes = showsDetectionBoxes
        view.attach(to: feed)
        return view
    }

    func updateUIView(_ view: ScanCameraView, context: Context) {
        view.attach(to: feed)
    }

    static func dismantleUIView(_ view: ScanCameraView, coordinator: ()) {
        view.attach(to: nil)
    }
}

final class ScanCameraView: UIView {
    fileprivate var showsDetectionBoxes = false
    private weak var feed: ScanPreviewFeed?
    private let renderer = CIContext(options: [.cacheIntermediates: false])
    private let camera = CALayer()
    private let contour = CAShapeLayer()
    private let guide = CAShapeLayer()
    private var lastTimestamp = -TimeInterval.infinity
    private var boundaryEdges: [SIMD2<Int>]?

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        backgroundColor = UIColor(white: 0.09, alpha: 1)
        isUserInteractionEnabled = false
        accessibilityElementsHidden = true

        camera.anchorPoint = .zero
        camera.bounds = CGRect(x: 0, y: 0, width: 1, height: 1)
        layer.addSublayer(camera)
        for shape in [guide, contour] {
            shape.fillColor = nil
            shape.lineCap = .round
            shape.lineJoin = .round
            layer.addSublayer(shape)
        }
        guide.strokeColor = UIColor.white.withAlphaComponent(0.65).cgColor
        guide.lineWidth = 1.5
        guide.lineDashPattern = [7, 10]
        contour.strokeColor = UIColor(red: 0.57, green: 1, blue: 0.85, alpha: 1).cgColor
        contour.lineWidth = 2
        contour.shadowColor = UIColor.black.cgColor
        contour.shadowOpacity = 0.5
        contour.shadowRadius = 1
        contour.shadowOffset = .zero
    }

    required init?(coder: NSCoder) { nil }

    fileprivate func attach(to next: ScanPreviewFeed?) {
        guard feed !== next else { return }
        if feed?.view === self { feed?.view = nil }
        clear()
        feed = next
        next?.view = self
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil { clear() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = min(bounds.width * 0.62, bounds.height * 0.53)
        let height = width * 1.35
        let oval = CGRect(x: bounds.midX - width / 2, y: bounds.midY - height / 2,
                          width: width, height: height)
        guide.path = UIBezierPath(ovalIn: oval).cgPath
    }

    fileprivate func clear() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        camera.contents = nil
        contour.path = nil
        guide.isHidden = showsDetectionBoxes
        CATransaction.commit()
        lastTimestamp = -.infinity
    }

    fileprivate func display(frame: ARFrame, faces: [ARFaceAnchor]) {
        guard let scene = window?.windowScene, bounds.width > 0, bounds.height > 0,
              frame.timestamp - lastTimestamp >= 1.0 / 18.0 else { return }
        let orientation = scene.interfaceOrientation
        guard orientation != .unknown else { return }
        lastTimestamp = frame.timestamp

        // Cap conversion cost independently of the camera sensor's resolution.
        let input = CIImage(cvPixelBuffer: frame.capturedImage)
        let maxDimension: CGFloat = showsDetectionBoxes ? 480 : 960
        let scale = min(1, maxDimension / max(input.extent.width, input.extent.height))
        let resized = input.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let image = renderer.createCGImage(resized, from: resized.extent.integral) else {
            clear()
            return
        }

        var placement = frame.displayTransform(for: orientation, viewportSize: bounds.size)
        // Preserve ARKit's front-camera reflection when supplied, or add a selfie reflection in view space.
        let addReflection = placement.a * placement.d - placement.b * placement.c > 0
        if addReflection {
            placement = placement.concatenating(CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: 1, ty: 0))
        }
        placement = placement.concatenating(CGAffineTransform(scaleX: bounds.width, y: bounds.height))
        let path = CGMutablePath()
        for face in faces where face.isTracked {
            let shape = outline(face, camera: frame.camera, orientation: orientation, reflect: addReflection)
            if showsDetectionBoxes {
                path.addRect(shape.boundingBoxOfPath)
            } else {
                path.addPath(shape)
            }
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        camera.setAffineTransform(placement)
        camera.contents = image
        contour.path = path
        guide.isHidden = showsDetectionBoxes || !path.isEmpty
        CATransaction.commit()
    }

    private func outline(_ face: ARFaceAnchor, camera: ARCamera,
                         orientation: UIInterfaceOrientation, reflect: Bool) -> CGPath {
        // Mesh topology is fixed across ARKit face anchors. Edges belonging to a single
        // triangle trace the face perimeter and the openings around the eyes and mouth.
        if boundaryEdges == nil {
            let indices = face.geometry.triangleIndices
            var edges = Set<SIMD2<Int>>()
            for start in stride(from: 0, to: indices.count, by: 3) {
                for corner in 0..<3 {
                    let a = Int(indices[start + corner])
                    let b = Int(indices[start + (corner + 1) % 3])
                    let edge = SIMD2(min(a, b), max(a, b))
                    if !edges.insert(edge).inserted { edges.remove(edge) }
                }
            }
            boundaryEdges = Array(edges)
        }
        let path = CGMutablePath()
        let vertices = face.geometry.vertices
        var projected = [Int: CGPoint]()
        func point(_ index: Int) -> CGPoint {
            if let cached = projected[index] { return cached }
            let world = face.transform * SIMD4(vertices[index], 1)
            var p = camera.projectPoint(SIMD3(world.x, world.y, world.z),
                                        orientation: orientation, viewportSize: bounds.size)
            if reflect { p.x = bounds.width - p.x }
            projected[index] = p
            return p
        }
        for edge in boundaryEdges ?? [] {
            path.move(to: point(edge.x))
            path.addLine(to: point(edge.y))
        }
        return path
    }
}
