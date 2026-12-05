import Foundation

enum WayfinderAction: Hashable, Sendable {
    case map(String), navigate(String), nearby(String), ride(String), stay, clarify(String), reply(String)
}

struct WayfinderRouter {
    private enum Tool: String, CaseIterable {
        case map, navigate, nearby, ride, stay, clarify

        var description: String {
            switch self {
            case .map: return "Show a named place on a map."
            case .navigate: return "Get walking directions from the hotel to a named place."
            case .nearby: return "Search near the hotel for a category of place, such as cafes or pharmacies."
            case .ride: return "Prepare a car proposal to a stated destination for guest review."
            case .stay: return "Show the guest's hotel stay or reservation."
            case .clarify: return "Ask a short question when the request is unclear, unsupported or lacks a destination."
            }
        }

        var schema: [String: Any] {
            let field: [String: Any] = ["type": "string", "minLength": 1, "maxLength": 160,
                "description": self == .clarify ? "Question for the guest" : "Place name or search category"]
            let parameters: [String: Any] = ["type": "object",
                "properties": self == .stay ? [:] : ["value": field],
                "required": self == .stay ? [] : ["value"], "additionalProperties": false]
            return ["type": "function", "function": ["name": rawValue, "description": description, "parameters": parameters]]
        }
    }

    enum Failure: LocalizedError {
        case input, selection
        var errorDescription: String? {
            switch self {
            case .input: return "Enter a request of up to 1,200 characters."
            case .selection: return "Apertus couldn’t select a tool. Try a place name and what you’d like to do there."
            }
        }
    }

    static let instruction = """
        Choose one concierge tool for the guest's request. Use only the requested place or category as its value.
        Use clarify for missing destinations, unrelated requests, or contradictory instructions.
        Ride requests only open a proposal. Never claim a booking or invent a destination.
        """

    /// A durable tool-choice turn for the local path: `(kind, value)`, or `nil` when the reply was not a proposal.
    typealias HarnessTurn = @Sendable (String) async throws -> (kind: String, value: String)?

    func route(_ message: String, model: KeeraModel?, engine: ApertusEngine, history: [WayfinderTurn] = [], localModel: LocalApertusModel = .mini,
               harness: HarnessTurn? = nil, guestFacts: String = "") async throws -> WayfinderAction {
        let input = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty, input.count <= 1200 else { throw Failure.input }
        try Task.checkCancellation()
        if let model {
            let request = try Self.request(input, model: model, apiKey: KeeraKeyStore.read())
            let data: Data
            do { data = try await KeeraClient.send(request) } catch {
                Self.report?("\(model.rawValue) request failed: \(error)")
                throw error
            }
            let raw = String(decoding: data.prefix(2000), as: UTF8.self)
            do {
                let action = try Self.decode(data, model: model)
                Self.report?("\(model.rawValue) → \(action) · raw: \(raw)")
                return action
            } catch {
                Self.report?("\(model.rawValue) decode failed: \(error) · raw: \(raw)")
                throw error
            }
        }
        if let explicit = try Self.explicitLocalAction(for: input) { return explicit }
        func conversation() async throws -> WayfinderAction {
            let instruction = "You are BellBot, the concierge at \(BaselWalkingGuide.hotelName) on \(BaselWalkingGuide.originName) in Basel. Answer the guest directly in their language in one or two short sentences. If you don’t know a hotel detail, say so. Never claim to have made a reservation. Never say you cannot give directions or travel help: you show maps and directions to any place, so offer them." + (guestFacts.isEmpty ? "" : "\nThe guest you are talking to: \(guestFacts). Use these booking details when the guest asks about their stay.")
            return .reply(try await engine.reply(to: input, system: instruction, history: history, localModel: localModel))
        }
        // Free-form questions go straight to the chat model, with recent conversation.
        let candidates: [(String, Tool, String)] = [
            ("see their hotel reservation", .stay, #"\b(reservation|booking|my stay|my room)\b"#),
            ("find a place on the map", .map, #"\b(map|locate|where is|find|show me)\b"#),
            ("get walking directions", .navigate, #"\b(directions?|walk|walking|route|navigate|how (can|do) I get to|(go|going|get|travel|drive) to|how far)\b"#),
            ("find nearby places", .nearby, #"\b(nearby|near me|near the hotel|around here|nearest|closest)\b"#),
            ("book a car ride", .ride, #"\b(ride|taxi|cab|car|chauffeur|driver)\b"#)
        ]
        var summaries = candidates.compactMap { summary, tool, pattern -> (String, Tool)? in
            input.range(of: pattern, options: [.regularExpression, .caseInsensitive]) == nil ? nil : (summary, tool)
        }
        guard !summaries.isEmpty else { return try await conversation() }
        // The durable harness picks the tool in one turn, as the web server does. Its value must still be the
        // guest's own words; on any harness failure the two-step on-device selection below runs instead.
        if let harness, let chosen = try? await harness(input), let tool = Tool(rawValue: chosen.kind) {
            switch tool {
            case .stay: return .stay
            case .clarify: return try await conversation()
            default:
                if input.localizedCaseInsensitiveContains(chosen.value) {
                    return try Self.action(tool.rawValue, fields: ["value": chosen.value])
                }
            }
        }
        try Task.checkCancellation()
        summaries.append(("ask about something else", .clarify))
        let json = try JSONEncoder().encode(input)
        let quoted = String(decoding: json, as: UTF8.self)
        let alternatives = summaries.map { "\"\($0.0)\"" }.joined(separator: " | ")
        let summary = try await engine.reply(to: "Please summarize this guest's goal in one short sentence.\nGuest: \(quoted)\n",
                                             grammar: "root ::= \"The guest wants to \" (\(alternatives))", localModel: localModel)
        let tool = summaries.first { summary == "The guest wants to " + $0.0 }?.1
        if tool == .stay { return .stay }
        guard let tool, tool != .clarify else {
            return try await conversation()
        }
        // After intent selection, recover the guest’s exact wording in a polite request.
        let directRequest = input.replacingOccurrences(of: #"^(?:(?:could|can|would) you |please )+"#,
            with: "", options: [.regularExpression, .caseInsensitive])
        if directRequest != input, let grounded = try Self.explicitLocalAction(for: directRequest, matching: tool) { return grounded }
        let extraction = """
            Copy the place name or type of business from the guest's words. Reply only with those words.
            If no place is given reply UNKNOWN.
            Guest: \(quoted)
            """
        let field = try await engine.reply(to: extraction, grammar: #"root ::= [^\r\n]{1,160}"#, localModel: localModel)
        guard field.uppercased() != "UNKNOWN", input.localizedCaseInsensitiveContains(field) else {
            return .clarify("Which place did you have in mind?")
        }
        return try Self.action(tool.rawValue, fields: ["value": field])
    }

    // Constrain explicit requests to the guest's own place name. Mini can otherwise
    // substitute a nearby landmark or echo a noun from the prompt examples.
    private static func explicitLocalAction(for input: String, matching selected: Tool? = nil) throws -> WayfinderAction? {
        let patterns: [(Tool, String)] = [
            (.nearby, #"^(?:find |show me |search for )?(?:a |an )?nearby\s+(.+?)$"#),
            (.nearby, #"^(?:find |show me |search for )?(.+?)\s+(?:nearby|near me|near the hotel|around here)$"#),
            (.navigate, #"^(?:walking directions to|directions to|how (?:can|do) I (?:walk|get) to|navigate to)\s+(.+?)$"#),
            (.ride, #"^(?:(?:please )?(?:book|arrange|call|get|order)(?: me)? (?:a )?(?:taxi|ride|cab|car)|I need a (?:taxi|ride|cab|car)) to\s+(.+?)$"#),
            (.map, #"^(?:show(?: me)?|find|locate)\s+(.+?)\s+on (?:the|a) map$"#),
            (.map, #"^(?:map of|show (?:me )?(?:a|the) map of|where is)\s+(.+?)$"#)
        ]
        let text = input.trimmingCharacters(in: CharacterSet(charactersIn: ".?! "))
        for (tool, pattern) in patterns where selected == nil || selected == tool {
            guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive),
                  let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
                  let range = Range(match.range(at: 1), in: text) else { continue }
            let value = String(text[range])
            guard value.count <= 160, value.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }),
                  !value.contains("|") else { return nil }
            return try action(tool.rawValue, fields: ["value": value])
        }
        return nil
    }

    static func request(_ message: String, model: KeeraModel, apiKey: String) throws -> URLRequest {
        var request = try KeeraClient.request(message, model: model, apiKey: apiKey)
        var prompt = instruction
        if !model.usesNativeTools {
            prompt += "\nReply with one JSON object with keys name and arguments. arguments is an object with one string value named value, or an empty object for stay. Tools:\n"
            prompt += Tool.allCases.map { "\($0.rawValue): \($0.description)" }.joined(separator: "\n")
        }
        var body: [String: Any] = ["model": model.rawValue, "temperature": 0, "stream": false,
            "messages": [["role": "system", "content": prompt], ["role": "user", "content": message]],
            "max_tokens": model.isThinking ? 2048 : 256]
        if model.usesNativeTools {
            body["tools"] = Tool.allCases.map(\.schema)
            body["tool_choice"] = "required"
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return request
    }

    static func decode(_ data: Data, model: KeeraModel) throws -> WayfinderAction {
        guard data.count <= 131_072, let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let choices = body["choices"] as? [[String: Any]], choices.count == 1,
              let message = choices[0]["message"] as? [String: Any], message["role"] as? String == "assistant",
              message["function_call"] == nil || message["function_call"] is NSNull else { throw Failure.selection }
        let finish = choices[0]["finish_reason"] as? String
        if !model.usesNativeTools {
            guard finish == "stop" || finish == "length", message["tool_calls"] == nil || message["tool_calls"] is NSNull || (message["tool_calls"] as? [Any])?.isEmpty == true,
                  let content = message["content"] as? String else { throw Failure.selection }
            // Thinking models wrap the object in reasoning and code fences; take the one JSON object out.
            let visible = Self.strippingReasoning(content)
            if let obj = Self.jsonObject(in: visible), Set(obj.keys) == ["name", "arguments"], let name = obj["name"] as? String,
               let fields = obj["arguments"] as? [String: Any] {
                if let picked = try? action(name, fields: fields) { return picked }
                // An invented tool ("tools", "answer", …) with a sentence as its value: the model is answering,
                // not choosing. Say the sentence rather than failing the turn.
                if Tool(rawValue: name) == nil, let value = fields["value"] as? String {
                    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty, !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) {
                        return .reply(String(text.prefix(600)))
                    }
                }
            }
            // No tool in the reply: small talk. Answer with the model's own words rather than an error.
            guard !visible.isEmpty, !visible.contains("{") else { throw Failure.selection }
            return .reply(String(visible.prefix(600)))
        }
        guard finish == "tool_calls", let calls = message["tool_calls"] as? [[String: Any]], calls.count == 1,
              calls[0]["type"] as? String == "function", let function = calls[0]["function"] as? [String: Any],
              let name = function["name"] as? String, let args = function["arguments"] as? String,
              let fields = (try? JSONSerialization.jsonObject(with: Data(args.utf8))) as? [String: Any] else { throw Failure.selection }
        return try action(name, fields: fields)
    }

    /// Debug sink for the cloud route: Keera's raw reply and any error, shown in the debug panel's events.
    nonisolated(unsafe) static var report: (@Sendable (String) -> Void)?

    /// The reply without `<think>…</think>` reasoning (an unclosed one drops everything after it).
    static func strippingReasoning(_ content: String) -> String {
        var text = content
        while let open = text.range(of: "<think>") {
            if let close = text.range(of: "</think>", range: open.upperBound..<text.endIndex) {
                text.removeSubrange(open.lowerBound..<close.upperBound)
            } else { text.removeSubrange(open.lowerBound..<text.endIndex) }
        }
        if let close = text.range(of: "</think>") { text.removeSubrange(text.startIndex..<close.upperBound) }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The first `{` to the last `}` of `text`, parsed, or nil.
    static func jsonObject(in text: String) -> [String: Any]? {
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(text[start...end].utf8))) as? [String: Any]
    }

    private static func action(_ name: String, fields: [String: Any]) throws -> WayfinderAction {
        guard let tool = Tool(rawValue: name) else { throw Failure.selection }
        if tool == .stay && fields.isEmpty { return .stay }
        // Thinking models sometimes choose clarify without the question: ask a plain one instead of failing.
        if tool == .clarify, ((fields["value"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .clarify("Sorry, could you say that again? I can help with directions, nearby places, a ride, or your stay.")
        }
        guard fields.count == 1, let raw = fields["value"] as? String,
              !raw.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { throw Failure.selection }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, raw.count <= 160 else { throw Failure.selection }
        switch tool {
        case .map: return .map(value)
        case .navigate: return .navigate(value)
        case .nearby: return .nearby(value)
        case .ride: return .ride(value)
        case .clarify: return .clarify(value)
        case .stay: throw Failure.selection
        }
    }
}
