import Foundation
import Network

/// Answers OpenAI-compatible `/v1/chat/completions` requests from a pluggable responder.
///
/// PiDurableKit reaches a model in one of three ways: a built-in pi-ai provider, Apple's
/// FoundationModels, or an OpenAI/Anthropic-compatible server. An in-process llama.cpp engine
/// (ApertusEngine.swift) is none of those, so this shim is the seam: it turns the engine into
/// the one shape the harness can already talk to.
///
/// **Known limit — this is why C2 cannot ride the harness.** llama.cpp's GBNF constrained
/// decoding is not expressible in pi-ai: `ConstrainedSamplingConfig` only carries
/// `openai_lark` / `openai_regex` / `json_schema`, and `OpenAICompletionsCompat` has no
/// arbitrary body passthrough. A request that goes through this server can ask for any
/// `grammar` field only if the responder adds it itself, out of band from the harness.
public final class LocalModelServer: @unchecked Sendable {
    /// Streams the assistant's reply for one user message, token by token.
    public typealias Responder = @Sendable (_ prompt: String) async -> [String]

    public let port: UInt16
    private let responder: Responder
    private let listener: NWListener
    private let queue = DispatchQueue(label: "probe.local-model-server")
    private let lock = NSLock()
    private var connections: [NWConnection] = []
    private var servedRequests = 0

    /// How many completions have been served. The exactly-once assertion reads this.
    public var requestCount: Int {
        lock.lock(); defer { lock.unlock() }
        return servedRequests
    }

    public init(port: UInt16 = 8099, responder: @escaping Responder) throws {
        self.port = port
        self.responder = responder
        guard let endpointPort = NWEndpoint.Port(rawValue: port) else {
            throw ProbeError.badPort(port)
        }
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        listener = try NWListener(using: parameters, on: endpointPort)
    }

    public func start() async throws {
        listener.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }
        let ready = ReadyFlag()
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready: ready.resolve(())
            case .failed(let error): ready.reject(error)
            default: break
            }
        }
        listener.start(queue: queue)
        try await ready.wait()
    }

    public func stop() {
        listener.cancel()
        lock.lock()
        let open = connections
        connections.removeAll()
        lock.unlock()
        open.forEach { $0.cancel() }
    }

    // MARK: - Connections

    private func accept(_ connection: NWConnection) {
        lock.lock(); connections.append(connection); lock.unlock()
        connection.start(queue: queue)
        receive(connection, buffer: Data())
    }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] chunk, _, isComplete, error in
            guard let self else { return }
            var data = buffer
            if let chunk { data.append(chunk) }
            if error != nil { connection.cancel(); return }

            if let request = HTTPRequest.parse(data) {
                Task { await self.respond(to: request, on: connection) }
            } else if isComplete {
                connection.cancel()
            } else {
                self.receive(connection, buffer: data)
            }
        }
    }

    private func respond(to request: HTTPRequest, on connection: NWConnection) async {
        lock.lock(); servedRequests += 1; lock.unlock()

        guard request.path.hasSuffix("/chat/completions") else {
            send(connection, status: "404 Not Found", contentType: "application/json", body: Data("{\"error\":\"not found\"}".utf8))
            return
        }

        let prompt = request.lastUserText
        let tokens = await responder(prompt)

        var head = "HTTP/1.1 200 OK\r\n"
        head += "Content-Type: text/event-stream\r\n"
        head += "Cache-Control: no-cache\r\n"
        head += "Connection: close\r\n\r\n"
        connection.send(content: Data(head.utf8), completion: .idempotent)

        for token in tokens {
            let payload = """
            {"id":"probe","object":"chat.completion.chunk","created":0,"model":"local",\
            "choices":[{"index":0,"delta":{"content":\(Self.jsonString(token))},"finish_reason":null}]}\n\n
            """
            connection.send(content: Data("data: \(payload)".utf8), completion: .idempotent)
        }

        let stop = """
        data: {"id":"probe","object":"chat.completion.chunk","created":0,"model":"local",\
        "choices":[{"index":0,"delta":{},"finish_reason":"stop"}],\
        "usage":{"prompt_tokens":8,"completion_tokens":\(tokens.count)}}\n\ndata: [DONE]\n\n
        """
        connection.send(content: Data(stop.utf8), isComplete: true, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private func send(_ connection: NWConnection, status: String, contentType: String, body: Data) {
        var head = "HTTP/1.1 \(status)\r\nContent-Type: \(contentType)\r\n"
        head += "Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var payload = Data(head.utf8)
        payload.append(body)
        connection.send(content: payload, isComplete: true, completion: .contentProcessed { _ in connection.cancel() })
    }

    private static func jsonString(_ value: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [value])
        let encoded = String(decoding: data ?? Data("[]".utf8), as: UTF8.self)
        return String(encoded.dropFirst().dropLast())
    }
}

// MARK: - Support

public enum ProbeError: Error, CustomStringConvertible {
    case badPort(UInt16)
    case timedOut(String)

    public var description: String {
        switch self {
        case .badPort(let port): return "invalid port \(port)"
        case .timedOut(let what): return "timed out waiting for \(what)"
        }
    }
}

/// Minimal HTTP request: enough for a JSON POST from pi-ai's OpenAI-completions client.
struct HTTPRequest {
    let path: String
    let body: Data

    static func parse(_ data: Data) -> HTTPRequest? {
        guard let headerEnd = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: data[..<headerEnd.lowerBound], as: UTF8.self)
        let lines = head.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }

        var length = 0
        for line in lines.dropFirst() {
            let lower = line.lowercased()
            if lower.hasPrefix("content-length:") {
                length = Int(line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) ?? 0
            }
        }
        let body = data[headerEnd.upperBound...]
        guard body.count >= length else { return nil }
        return HTTPRequest(path: String(parts[1]), body: Data(body.prefix(length)))
    }

    /// The last `user` message, which is what a one-turn probe sends.
    var lastUserText: String {
        guard
            let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
            let messages = object["messages"] as? [[String: Any]]
        else { return "" }
        for message in messages.reversed() where message["role"] as? String == "user" {
            if let text = message["content"] as? String { return text }
        }
        return ""
    }
}

/// One-shot async rendezvous for a listener state transition.
final class ReadyFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<Void, Error>?
    private var continuation: CheckedContinuation<Void, Error>?

    func resolve(_ value: Void) { settle(.success(value)) }
    func reject(_ error: Error) { settle(.failure(error)) }

    private func settle(_ outcome: Result<Void, Error>) {
        lock.lock()
        if result != nil { lock.unlock(); return }
        result = outcome
        let waiting = continuation
        continuation = nil
        lock.unlock()
        switch outcome {
        case .success: waiting?.resume()
        case .failure(let error): waiting?.resume(throwing: error)
        }
    }

    func wait() async throws {
        try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            if let result {
                lock.unlock()
                continuation.resume(with: result)
                return
            }
            self.continuation = continuation
            lock.unlock()
        }
    }
}
