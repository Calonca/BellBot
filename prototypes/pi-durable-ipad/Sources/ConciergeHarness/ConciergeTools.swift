import Foundation
import PiDurableKit

/// One concierge tool: the six `WayfinderRouter` offers on the iPad (Sources/Concierge/WayfinderTools.swift) and
/// `src/web-app/dev_server.py` offers on the dev machine.
public enum ConciergeTool: String, CaseIterable, Sendable {
    case map
    case navigate
    case nearby
    case ride
    case stay
    case clarify

    /// The description the model sees, verbatim from `TOOLS` in `dev_server.py`.
    public var summary: String {
        switch self {
        case .map: return "Show a named place on a map."
        case .navigate: return "Get walking directions from the hotel to a named place."
        case .nearby: return "Search near the hotel for a category of place, such as cafes or pharmacies."
        case .ride: return "Prepare a car proposal to a stated destination for guest review."
        case .stay: return "Show the guest's hotel stay or reservation."
        case .clarify: return "Ask a short question when the request is unclear, unsupported or lacks a destination."
        }
    }

    /// The tool's arguments: `stay` takes none, every other tool takes one string `value`.
    var parameters: JSONSchema {
        guard self != .stay else { return .object() }
        return .object([
            "value": .string(self == .clarify ? "Question for the guest" : "Place name or search category")
        ])
    }
}

/// What routing decides: one tool and its value. The guest confirms it in the UI; it changes no state here.
public struct ConciergeAction: Codable, Sendable, Hashable {
    public let kind: String
    public let value: String

    public init(kind: String, value: String) {
        self.kind = kind
        self.value = value
    }

    /// The structured output every concierge tool returns (and declares).
    public static let schema = JSONSchema.object([
        "kind": .string("The concierge tool that was chosen."),
        "value": .string("Its place, category, or question; empty for stay."),
    ])
}

/// The routing prompt, verbatim from `ROUTER_INSTRUCTION` in `src/web-app/dev_server.py`.
public enum ConciergePrompt {
    public static let router = """
    Choose one concierge tool for the guest's request. Use only the requested place or category as its value.
    Use clarify for missing destinations, unrelated requests, or contradictory instructions.
    Ride requests only open a proposal. Never claim a booking or invent a destination.
    """

    /// The envelope a model answers in. `nativeTools` sends only `ROUTER_INSTRUCTION` and the tool schemas;
    /// `jsonForm` appends the prompt's JSON-object instruction, for a local server that cannot emit tool calls.
    /// Either way both shapes are decoded (native first).
    public static func instructions(for envelope: RouteEnvelope) -> String {
        guard envelope == .jsonForm else { return router }
        var prompt = router
        prompt += "\nReply with one JSON object with keys name and arguments. arguments is an object with one "
        prompt += "string value named value, or an empty object for stay. Tools:\n"
        prompt += ConciergeTool.allCases.map { "\($0.rawValue): \($0.summary)" }.joined(separator: "\n")
        return prompt
    }
}

/// The six tools as proposal-only durable tools.
///
/// They validate their arguments, return `{kind, value}` as structured output, and end the run (`terminate`), so a
/// routing turn costs exactly one model request and leaves exactly one assistant message. They touch no store: the
/// guest confirms a proposal in the UI, and the durable stay state stays in `SignedStayStore` on the device.
public enum ConciergeTools {
    public static let extensionName = "concierge"

    /// Arguments of the five tools that take a value.
    private struct ValueArguments: Codable, Sendable {
        let value: String
    }

    /// Installs the six tools; `envelope` only changes the prompt section, never the decoder.
    public static func make(envelope: RouteEnvelope) -> Extension {
        Extension(extensionName) {
            ConciergeTool.allCases.map { proposal($0) }
            PromptSection("concierge-router", tag: false, text: ConciergePrompt.instructions(for: envelope))
        }
    }

    private static func proposal(_ tool: ConciergeTool) -> Tool {
        if tool == .stay {
            return Tool(tool.rawValue, description: tool.summary, parameters: tool.parameters, replay: .safe) { (_: JSONValue, _: ToolCallContext) in
                try result(tool, fields: [:])
            }
            .returningStructuredOutput(ConciergeAction.schema)
        }
        return Tool(tool.rawValue, description: tool.summary, parameters: tool.parameters, replay: .safe) {
            (arguments: ValueArguments, _: ToolCallContext) in
            try result(tool, fields: ["value": .string(arguments.value)])
        }
        .returningStructuredOutput(ConciergeAction.schema)
    }

    /// The proposal the tool hands back: the same validation the decoder applies, so a call that reaches `execute`
    /// and a reply that reaches `decode` cannot disagree.
    private static func result(_ tool: ConciergeTool, fields: JSONObject) throws -> ToolResult {
        let action = try ConciergeDecode.action(name: tool.rawValue, fields: fields)
        return try ToolResult.structured(action).terminating()
    }
}
