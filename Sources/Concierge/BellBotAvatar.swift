import SceneKit
import SwiftUI

/// A SceneKit rendition of the original tablet, sensor bar, tapered base and lidar rig.
struct BellBotAvatar: UIViewRepresentable {
    enum Mood: String { case ready, listening, thinking, speaking }
    var mood: Mood
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeUIView(context: Context) -> SCNView {
        let view = SCNView()
        let scene = SCNScene()
        view.scene = scene
        view.backgroundColor = UIColor(red: 0.16, green: 0.25, blue: 0.22, alpha: 1)
        view.antialiasingMode = .multisampling4X
        view.preferredFramesPerSecond = 30
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        let room = scene.rootNode
        func finish(_ value: UInt32, metal: CGFloat = 0, glow: Bool = false) -> SCNMaterial {
            let color = UIColor(red: CGFloat(value >> 16) / 255, green: CGFloat((value >> 8) & 255) / 255,
                                blue: CGFloat(value & 255) / 255, alpha: 1)
            let material = SCNMaterial()
            material.lightingModel = .physicallyBased
            material.diffuse.contents = color
            material.metalness.contents = metal
            material.roughness.contents = metal > 0 ? 0.33 : 0.52
            if glow { material.emission.contents = color }
            return material
        }
        let shell = finish(0xeae8df), dark = finish(0x192828), glass = finish(0x0e2028, metal: 0.18)
        let teal = finish(0x1a817b, metal: 0.20), cyan = finish(0x70e5db, glow: true)
        let nickel = finish(0xa6aba3, metal: 0.55), brass = finish(0xc6a571, metal: 0.55)
        @discardableResult
        func place(_ geometry: SCNGeometry, _ mat: SCNMaterial, _ at: SCNVector3, in parent: SCNNode) -> SCNNode {
            let n = SCNNode(geometry: geometry)
            geometry.firstMaterial = mat
            n.position = at
            parent.addChildNode(n)
            return n
        }
        func box(_ w: CGFloat, _ h: CGFloat, _ d: CGFloat, _ bevel: CGFloat = 0) -> SCNBox {
            let g = SCNBox(width: w, height: h, length: d, chamferRadius: bevel)
            g.chamferSegmentCount = 5
            return g
        }
        func cylinder(_ r: CGFloat, _ h: CGFloat) -> SCNCylinder {
            let g = SCNCylinder(radius: r, height: h)
            g.radialSegmentCount = 80
            return g
        }
        let robot = SCNNode()
        room.addChildNode(robot)
        robot.eulerAngles.y = -0.22
        place(cylinder(0.244, 0.058), dark, .init(0, 0.047, 0), in: robot)
        place(cylinder(0.246, 0.008), cyan, .init(0, 0.074, 0), in: robot)
        place(cylinder(0.216, 0.06), dark, .init(0, 0.098, 0), in: robot)
        place(cylinder(0.055, 0.028), glass, .init(0, 0.093, 0.218), in: robot)
        let base = SCNTube(innerRadius: 0, outerRadius: 0.29, height: 0.065)
        base.radialSegmentCount = 80
        place(base, shell, .init(0, 0.146, 0), in: robot)
        let cone = SCNCone(topRadius: 0.211, bottomRadius: 0.29, height: 0.249)
        cone.radialSegmentCount = 80
        place(cone, shell, .init(0, 0.302, 0), in: robot)
        place(cylinder(0.292, 0.019), teal, .init(0, 0.171, 0), in: robot)
        place(cylinder(0.186, 0.021), nickel, .init(0, 0.432, 0), in: robot)
        place(cylinder(0.039, 0.39), shell, .init(0, 0.631, 0), in: robot)
        place(cylinder(0.052, 0.022), teal, .init(0, 0.455, 0), in: robot)
        place(box(0.16,0.044,0.057,0.012), nickel, .init(0,0.823,0), in: robot)
        let head = SCNNode()
        head.name = "head"
        head.position = .init(0, 0.985, 0)
        head.eulerAngles.x = -0.085
        robot.addChildNode(head)
        place(box(0.4,0.275,0.044,0.02), shell, .init(0,0,0), in: head)
        place(box(0.367,0.237,0.012,0.006), glass, .init(0,0,0.024), in: head)
        place(box(0.165,0.026,0.031,0.009), dark, .init(0,0.149,0), in: head)
        for x: Float in [-0.052,0,0.052] {
            place(SCNSphere(radius: x == 0 ? 0.008 : 0.005), nickel, .init(x,0.149,0.016), in: head)
        }
        for side: Float in [-1,1] {
            let eye = place(SCNSphere(radius: 0.018), cyan, .init(side * 0.066,0.024,0.032), in: head)
            eye.scale = .init(0.83,1.14,0.22)
            let ear = place(box(0.009,0.063,0.027,0.004), teal, .init(side * 0.202,0,0), in: head)
            ear.name = side < 0 ? "leftEar" : "rightEar"
        }
        let smile = SCNNode()
        smile.name = "mouth"
        smile.position = .init(0,-0.024,0.034)
        head.addChildNode(smile)
        for i in 0...16 {
            let x = Float(i - 8) / 8
            place(SCNSphere(radius: 0.004), cyan, .init(0.035*x, 0.012*x*x-0.012, 0), in: smile)
        }

        let wall = finish(0x52675a), oak = finish(0x886247)
        place(box(12,5,0.16), wall, .init(0,1.25,-1.3), in: room)
        for i in 0...26 {
            place(box(0.032,4,0.1,0.006), oak, .init(-2.4 + Float(i)*0.058,1.25,-1.17), in: room)
        }
        let led = finish(0xffdfaf, glow: true)
        for x: Float in [-0.78, 0.77] {
            place(box(0.052,0.42,0.07,0.018), brass, .init(x,1.07,-1.16), in: room)
            place(box(0.028,0.34,0.022,0.01), led, .init(x,1.07,-1.114), in: room)
        }
        place(box(10,0.04,10), finish(0x817a68), .init(0,-0.022,0), in: room)
        place(box(10,0.08,0.11), brass, .init(0,0.039,-1.18), in: room)
        let camera = SCNNode()
        camera.camera = SCNCamera()
        camera.camera?.fieldOfView = 33
        camera.camera?.projectionDirection = .vertical
        camera.camera?.zNear = 0.02
        camera.position = .init(0.26,0.85,2.28)
        camera.look(at: .init(0,0.565,0))
        room.addChildNode(camera)
        view.pointOfView = camera
        func lamp(_ type: SCNLight.LightType, _ intensity: CGFloat, _ at: SCNVector3, _ color: UIColor) -> SCNNode {
            let n = SCNNode()
            let l = SCNLight()
            l.type = type
            l.color = color
            l.intensity = intensity
            n.light = l
            n.position = at
            n.look(at: .init(0,0.45,0))
            room.addChildNode(n)
            return n
        }
        let key = lamp(.directional, 1300, .init(-2,3,2.5), .init(red: 1, green: 0.91, blue: 0.77, alpha: 1))
        key.light?.castsShadow = true
        key.light?.shadowRadius = 5
        key.light?.shadowSampleCount = 8
        key.light?.orthographicScale = 3
        key.light?.shadowColor = UIColor.black.withAlphaComponent(0.28)
        _ = lamp(.ambient, 450, .init(0,2,2), .white)
        _ = lamp(.omni, 160, .init(0.9,1.5,0.6), .init(red: 0.75, green: 0.95, blue: 1, alpha: 1))
        if let model = teamModel() {
            let bounds = model.boundingBox
            let width = bounds.max.x - bounds.min.x
            let height = bounds.max.y - bounds.min.y
            let depth = bounds.max.z - bounds.min.z
            let extent = max(width, height, depth)
            if extent.isFinite && extent > 0 {
                let scale = 1.12 / extent
                model.scale = .init(scale, scale, scale)
                model.position = .init(-scale * (bounds.max.x + bounds.min.x) / 2,
                                       0.56 - scale * (bounds.max.y + bounds.min.y) / 2,
                                       -scale * (bounds.max.z + bounds.min.z) / 2)
                robot.removeFromParentNode()
                room.addChildNode(model)
                context.coordinator.teamModel = model
            }
        }
        return view
    }

    private func teamModel() -> SCNNode? {
        for ext in ["scn", "usdz"] {
            guard let url = Bundle.main.url(forResource: "BellBotCharacter", withExtension: ext),
                  let scene = try? SCNScene(url: url, options: [.animationImportPolicy: SCNSceneSource.AnimationImportPolicy.doNotPlay])
            else { continue }
            return scene.rootNode.clone()
        }
        return nil
    }

    final class Coordinator {
        var lastMood: Mood?
        var reduced = false
        var teamModel: SCNNode?
    }
    func makeCoordinator() -> Coordinator { Coordinator() }

    func updateUIView(_ view: SCNView, context: Context) {
        guard context.coordinator.lastMood != mood || context.coordinator.reduced != reduceMotion else { return }
        context.coordinator.lastMood = mood
        context.coordinator.reduced = reduceMotion
        if let model = context.coordinator.teamModel {
            func updateClips(on node: SCNNode) {
                for key in node.animationKeys {
                    guard let player = node.animationPlayer(forKey: key) else { continue }
                    if !reduceMotion && key == mood.rawValue { player.play() }
                    else { player.stop() }
                }
            }
            updateClips(on: model)
            model.enumerateChildNodes { node, _ in updateClips(on: node) }
            return
        }
        guard let head = view.scene?.rootNode.childNode(withName: "head", recursively: true) else { return }
        head.removeAllActions()
        let mouth = head.childNode(withName: "mouth", recursively: false)
        mouth?.removeAllActions()
        mouth?.scale = .init(1,1,1)
        head.eulerAngles = .init(-0.085, mood == .thinking ? 0.14 : 0, mood == .listening ? 0.09 : 0)
        for name in ["leftEar","rightEar"] {
            head.childNode(withName: name, recursively: false)?.geometry?.firstMaterial?.emission.contents =
                mood == .listening ? UIColor.cyan : UIColor.black
        }
        guard !reduceMotion else { return }
        if mood == .speaking {
            mouth?.runAction(.repeatForever(.sequence([.scale(to: 1.45, duration: 0.16), .scale(to: 1, duration: 0.2)])))
        } else if mood == .thinking {
            let turn = SCNAction.rotateBy(x: 0, y: 0.1, z: 0, duration: 0.9)
            turn.timingMode = .easeInEaseOut
            head.runAction(.repeatForever(.sequence([turn,turn.reversed()])))
        }
    }
}
