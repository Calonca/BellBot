import Foundation

@main enum WayfinderChecks {
    static func main() async throws {
        let discovered = KeeraModel(rawValue: "catalog/new-chat-model")!
        for model in KeeraModel.allCases + [discovered] {
            let request = try WayfinderRouter.request("Find coffee", model: model, apiKey: "test-only")
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            precondition(body["model"] as? String == model.rawValue)
            if !model.usesNativeTools {
                precondition(body["tools"] == nil)
            } else {
                let tools = body["tools"] as! [[String: Any]]
                let names = tools.map { ($0["function"] as! [String: Any])["name"] as! String }
                precondition(Set(names) == ["map", "navigate", "nearby", "ride", "stay", "clarify"])
            }
            for (tool, value, expected) in [
                ("nearby", "coffee", WayfinderAction.nearby("coffee")), ("map", "Kunstmuseum Basel", .map("Kunstmuseum Basel")),
                ("navigate", "Basel SBB", .navigate("Basel SBB")), ("ride", "EuroAirport Basel", .ride("EuroAirport Basel")),
                ("clarify", "Where to?", .clarify("Where to?")), ("stay", "", .stay)
            ] {
                let fields = value.isEmpty ? [:] : ["value": value]
                let actual = try WayfinderRouter.decode(response(model, tool, fields), model: model)
                precondition(actual == expected)
            }
            for (tool, fields) in [
                ("charge", [:]), ("stay", ["value": "wrong"]), ("ride", ["value": " "]),
                ("ride", ["value": "EuroAirport Basel", "confirm": "yes"]), ("map", ["value": String(repeating: "a", count: 161)])
            ] {
                let unexpected = try? WayfinderRouter.decode(response(model, tool, fields), model: model)
                precondition(unexpected == nil)
            }
        }
        print("Wayfinder schemas and strict decoding passed for bundled and discovered Keera selections.")
        if CommandLine.arguments.dropFirst().first == "--live" {
            guard let key = readLine(), !key.isEmpty else { throw KeeraKeyStore.Failure.missing }
            let request = try WayfinderRouter.request("Show me a map of Basel SBB", model: .eightB, apiKey: key)
            let data = try await KeeraClient.send(request)
            let result = try WayfinderRouter.decode(data, model: .eightB)
            guard case .map(let value) = result,
                  ["basel sbb", "bahnhof basel sbb", "basel sbb station"].contains(value.lowercased()) else {
                throw WayfinderRouter.Failure.selection
            }
            print("Live Keera 8B native tool: map · Basel SBB")
        } else if let path = CommandLine.arguments.dropFirst().first {
            let engine = ApertusEngine(modelURL: URL(fileURLWithPath: path))
            let question = "How do you say thank you in German?"
            let reply = try await WayfinderRouter().route(question, model: nil, engine: engine)
            guard case .reply(let text) = reply, text.localizedCaseInsensitiveContains("danke") else {
                throw NSError(domain: "Unexpected conversational reply: \(reply)", code: 1)
            }
            print("\(question) -> \(text)")
            let followUp = "And in French?"
            let history = [WayfinderTurn(guest: true, text: question), WayfinderTurn(guest: false, text: text)]
            let continued = try await WayfinderRouter().route(followUp, model: nil, engine: engine, history: history)
            guard case .reply(let french) = continued, french.localizedCaseInsensitiveContains("merci") else {
                throw NSError(domain: "Unexpected follow-up: \(continued)", code: 1)
            }
            print("\(followUp) -> \(french)")
            for (input, target) in [
                ("Show me Kunstmuseum Basel on the map", WayfinderAction.map("Kunstmuseum Basel")), ("Find nearby cafés", .nearby("cafés")),
                ("Find a nearby café", .nearby("café")), ("Directions to Basel SBB", .navigate("Basel SBB")),
                ("Walking directions to Basel SBB", .navigate("Basel SBB")), ("Book a taxi to EuroAirport Basel", .ride("EuroAirport Basel")),
                ("Could you show me a map of Basel SBB?", .map("Basel SBB")),
                ("Show my hotel reservation", .stay)
            ] {
                let actual = try await WayfinderRouter().route(input, model: nil, engine: engine)
                print("\(input) -> \(actual)")
                guard actual == target else {
                    throw NSError(domain: "Unexpected local tool for \(input): \(actual)", code: 1)
                }
            }
        }
    }

    static func response(_ model: KeeraModel, _ tool: String, _ fields: [String: String]) throws -> Data {
        var message: [String: Any] = ["role": "assistant"]
        if !model.usesNativeTools {
            let envelope: [String: Any] = ["name": tool, "arguments": fields]
            message["content"] = String(decoding: try JSONSerialization.data(withJSONObject: envelope), as: UTF8.self)
        } else {
            let encoded = String(decoding: try JSONSerialization.data(withJSONObject: fields), as: UTF8.self)
            message["tool_calls"] = [["type": "function", "function": ["name": tool, "arguments": encoded]]]
        }
        return try JSONSerialization.data(withJSONObject: ["choices": [[
            "finish_reason": model.usesNativeTools ? "tool_calls" : "stop", "message": message
        ]]])
    }
}
