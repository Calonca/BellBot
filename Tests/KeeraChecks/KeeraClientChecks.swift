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
        print("Keera request and response checks passed for all four models.")
    }

    static func response(content: String, finish: String = "stop", extra: [String: Any] = [:]) -> Data {
        var message: [String: Any] = ["role": "assistant", "reasoning_content": "cancelCar", "content": content]
        message.merge(extra) { _, value in value }
        return try! JSONSerialization.data(withJSONObject: ["choices": [["finish_reason": finish, "message": message]]])
    }
}
