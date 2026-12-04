import Foundation
import PiDurableKit

/// Why a model reply was not a usable proposal.
public enum ConciergeDecodeError: Error, Sendable, Hashable {
    /// A strict-decode failure; the message is the diagnostic, never shown to the guest.
    case rejected(String)
}

/// The routing decode, mirroring `dev_server.py`'s `route()` and `WayfinderTools.swift`'s strict reader.
///
/// Two envelopes are accepted, native first:
/// 1. a native tool call: `stopReason == .toolUse`, exactly one call, arguments a JSON object;
/// 2. the prompt's JSON form: `stopReason == .stop`, no tool calls, text `{"name": ..., "arguments": {...}}`.
///
/// Both go through one validation (`action(name:fields:)`), so accepting the JSON form is not a loosening: the same
/// tool set and the same checks apply, only the envelope differs. Everything else is rejected with
/// `SELECTION_ERROR`; the reason travels separately in `RouteResult.detail`.
public enum ConciergeDecode {
    /// The guest-facing rejection. Verbatim from `SELECTION_ERROR` in `dev_server.py`, typographic apostrophe
    /// included — the UI compares it, so it must not drift.
    public static let selectionError = "Apertus couldn’t select a tool. Try a place name and what you’d like to do there."

    /// Which envelope the reply arrived in. Diagnostics only; the caller never needs it to act.
    public enum Form: String, Sendable, Hashable {
        case nativeToolCall
        case jsonForm
    }

    public struct Decoded: Sendable, Hashable {
        public let action: ConciergeAction
        public let form: Form
    }

    /// The one validation both envelopes share (dev_server.py `tool_action`).
    public static func action(name: String, fields: JSONObject) throws -> ConciergeAction {
        guard let tool = ConciergeTool(rawValue: name) else {
            throw ConciergeDecodeError.rejected("unknown tool \(name)")
        }
        if tool == .stay, fields.isEmpty {
            return ConciergeAction(kind: ConciergeTool.stay.rawValue, value: "")
        }
        guard fields.count == 1, let raw = fields["value"]?.stringValue else {
            throw ConciergeDecodeError.rejected("\(name) needs exactly one string value, got \(fields.count) field(s)")
        }
        guard !raw.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
            throw ConciergeDecodeError.rejected("the value contains control characters")
        }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, raw.unicodeScalars.count <= 160, tool != .stay else {
            throw ConciergeDecodeError.rejected("the value is empty, too long, or \(name) takes no value")
        }
        return ConciergeAction(kind: tool.rawValue, value: value)
    }

    /// Decodes one assistant reply. Throws `ConciergeDecodeError`; the caller turns that into `SELECTION_ERROR`.
    public static func decode(_ message: AssistantMessage) throws -> Decoded {
        let calls = message.toolCalls
        if message.stopReason == .toolUse {
            guard calls.count == 1 else {
                throw ConciergeDecodeError.rejected("a tool-use reply carried \(calls.count) calls, not 1")
            }
            let call = calls[0]
            guard call.argumentsError == nil else {
                throw ConciergeDecodeError.rejected("the tool call's arguments were not an object")
            }
            return Decoded(action: try action(name: call.name, fields: call.arguments), form: .nativeToolCall)
        }

        // The prompt's JSON form: only a plain stop answer, never a partial or erroring one.
        guard message.stopReason == .stop, calls.isEmpty else {
            throw ConciergeDecodeError.rejected("stopReason \(message.stopReason.rawValue) with \(calls.count) tool call(s)")
        }
        let text = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let object: JSONObject
        do {
            guard case .object(let parsed) = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) else {
                throw ConciergeDecodeError.rejected("the reply was not a JSON object")
            }
            object = parsed
        } catch let error as ConciergeDecodeError {
            throw error
        } catch {
            throw ConciergeDecodeError.rejected("the reply was not valid JSON")
        }
        guard Set(object.keys) == ["name", "arguments"] else {
            throw ConciergeDecodeError.rejected("the JSON form must have exactly name and arguments")
        }
        guard let name = object["name"]?.stringValue, let arguments = object["arguments"]?.objectValue else {
            throw ConciergeDecodeError.rejected("name must be a string and arguments an object")
        }
        return Decoded(action: try action(name: name, fields: arguments), form: .jsonForm)
    }
}
