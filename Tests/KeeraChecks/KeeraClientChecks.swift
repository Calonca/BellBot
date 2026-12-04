import Foundation

@main
enum KeeraClientChecks {
    static func main() throws {
        let guest = "When is my driver arriving?"
        for model in KeeraModel.allCases {
            let request = try KeeraClient.request(guest, model: model, apiKey: "test-only")
            precondition(request.url?.absoluteString == "https://gateway.keera.ch/api/v1/chat/completions")
            precondition(request.httpMethod == "POST")
            precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-only")
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            precondition(body["model"] as? String == model.rawValue && body["tools"] == nil)
            let messages = body["messages"] as! [[String: String]]
            precondition(messages.count == 2 && messages.last == ["role": "user", "content": guest])
        }
        let catalog = Data("""
            {"data":[{"id":"demo/chat"},{"id":"demo/chat"},{"id":"custom-vector","display_name":"BGE M3"},
                     {"id":"demo/whisper-large-v3"},{"id":"search","kind":"rerank"},{"id":"local-apertus-mini"},
                     {"id":"router","destinations":["demo/chat"]},{"id":"apertus-v1-5-8b"}]}
            """.utf8)
        let choices = try KeeraClient.models(from: catalog)
        precondition(choices.map(\.id) == ["apertus-v1-5-8b", "demo/chat", "router"])
        for model in choices {
            let request = try KeeraClient.testRequest(model: model, apiKey: "test-only")
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            let messages = body["messages"] as! [[String: String]]
            precondition(messages == [["role": "user", "content": KeeraClient.testPrompt]])
            precondition(body["model"] as? String == model.rawValue && body["tools"] == nil)
        }
        let sample = try KeeraClient.content(from: response(content: " Basel. "))
        precondition(sample == "Basel.")
        precondition((try? KeeraClient.request(guest, model: .eightB, apiKey: "a\nb")) == nil)
        for action in HotelAction.allCases {
            let result = try KeeraClient.action(from: response(content: action.rawValue))
            precondition(result == action)
        }
        let unknown = try KeeraClient.action(from: response(content: "unknown"))
        precondition(unknown == nil)
        for data in [
            response(content: "showCar\ncancelCar"), response(content: "showCar", finish: "length"),
            response(content: "showCar", extra: ["tool_calls": [["id": "1"]]]),
            response(content: "<think>cancelCar</think>showCar"), Data("{}".utf8)
        ] {
            do { _ = try KeeraClient.action(from: data); fatalError("Accepted malformed output") } catch {}
        }
        print("Keera catalog, model test and classification checks passed.")
    }

    static func response(content: String, finish: String = "stop", extra: [String: Any] = [:]) -> Data {
        var message: [String: Any] = ["role": "assistant", "reasoning_content": "cancelCar", "content": content]
        message.merge(extra) { _, value in value }
        return try! JSONSerialization.data(withJSONObject: ["choices": [["finish_reason": finish, "message": message]]])
    }
}
