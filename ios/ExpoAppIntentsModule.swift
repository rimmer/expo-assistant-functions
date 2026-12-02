import AppIntents
import ExpoModulesCore
import Foundation

protocol AnyIntentParameter {
    var anyWrappedValue: Any? { get }
}

@available(iOS 16.0, *)
extension IntentParameter: AnyIntentParameter {
    var anyWrappedValue: Any? {
        return self.wrappedValue
    }
}

public func anyToDictionary(parent: Any) -> [String: Any] {
    return Mirror(reflecting: parent).children.reduce(into: [:]) { dict, child in
        if let label = child.label {
            dict[label] = (child.value as? AnyIntentParameter)?.anyWrappedValue
        }
    }
}

public struct AppIntentBridgeError: LocalizedError {
    public let code: String
    public let message: String
    public let details: Any?

    public init(code: String, message: String, details: Any? = nil) {
        self.code = code
        self.message = message
        self.details = details
    }

    public var errorDescription: String? { message }
}

@available(iOS 16.0, *)
extension AppIntentBridgeError: CustomLocalizedStringResourceConvertible {
    public var localizedStringResource: LocalizedStringResource { "\(message)" }
}

extension AppIntentBridgeError: CustomNSError {
    public static var errorDomain: String { "ExpoAppIntents.AppIntentBridgeError" }
    public var errorCode: Int { 1 }
    public var errorUserInfo: [String: Any] {
        var userInfo: [String: Any] = [
            NSLocalizedDescriptionKey: message,
            "ExpoAppIntentsCode": code,
        ]
        if let details = details {
            userInfo["ExpoAppIntentsDetails"] = details
        }
        return userInfo
    }
}


public class ExpoAppIntentsModule: Module {
    private struct Request {
        let name: String
        let parameters: [String: Any]
        let continuation: CheckedContinuation<[String: Any], Error>
        var ownerID: ObjectIdentifier?
        weak var owner: ExpoAppIntentsModule?
    }

    private static let lock = NSLock()
    private static weak var currentInstance: ExpoAppIntentsModule?
    private static var ready = false
    private static var requests: [String: Request] = [:]
    private static let timeout: TimeInterval = 25

    public func definition() -> ModuleDefinition {
        Name("ExpoAppIntents")
        Events("onIntent", "onIntentCancelled")

        OnCreate {
            Self.lock.lock()
            Self.currentInstance = self
            Self.ready = false
            Self.lock.unlock()
        }

        OnDestroy {
            Self.lock.lock()
            if Self.currentInstance === self {
                Self.currentInstance = nil
                Self.ready = false
            }
            let ownerID = ObjectIdentifier(self)
            let ids = Self.requests.compactMap { id, request in
                request.ownerID == ownerID ? id : nil
            }
            let pending = ids.compactMap { Self.requests.removeValue(forKey: $0) }
            Self.lock.unlock()
            for request in pending {
                request.continuation.resume(throwing: AppIntentBridgeError(
                    code: "RUNTIME_DESTROYED", message: "The JavaScript runtime was destroyed.", details: nil))
            }
        }

        Function("setBridgeReady") {
            Self.lock.lock()
            guard Self.currentInstance === self else {
                Self.lock.unlock()
                return
            }
            Self.ready = true
            let ids = Array(Self.requests.keys)
            Self.lock.unlock()
            for id in ids { Self.deliver(id) }
        }

        Function("isIntentValid") { (id: String) -> Bool in
            Self.lock.lock()
            defer { Self.lock.unlock() }
            return Self.requests[id]?.ownerID == ObjectIdentifier(self)
        }

        Function("completeIntent") { (id: String, result: [String: Any]) -> Bool in
            return Self.finish(id, result: .success(result), module: self)
        }

        Function("failIntent") { (id: String, resultJSON: String) -> Bool in
            let error: AppIntentBridgeError
            if let data = resultJSON.data(using: .utf8),
               let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                error = AppIntentBridgeError(
                    code: result["code"] as? String ?? "FUNCTION_ERROR",
                    message: result["message"] as? String ?? "Unknown error",
                    details: result["details"])
            } else {
                error = AppIntentBridgeError(
                    code: "INVALID_ERROR",
                    message: "The JavaScript error could not be decoded.",
                    details: nil)
            }
            return Self.finish(id, result: .failure(error), module: self)
        }
    }

    /// Starts a host when necessary, then waits for a registered JavaScript handler.
    public static func invoke(
        name: String,
        parameters: [String: Any],
        startHost: (@MainActor () throws -> Void)? = nil
    ) async throws -> [String: Any] {
        try Task.checkCancellation()
        if !hasRuntime() {
            guard let startHost = startHost else {
                throw AppIntentBridgeError(code: "RUNTIME_UNAVAILABLE", message: "The JavaScript runtime is unavailable.", details: nil)
            }
            try await MainActor.run { try startHost() }
        }
        let id = UUID().uuidString
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                if Task.isCancelled {
                    lock.unlock()
                    continuation.resume(throwing: CancellationError())
                    return
                }
                requests[id] = Request(name: name, parameters: parameters, continuation: continuation)
                lock.unlock()
                DispatchQueue.main.asyncAfter(deadline: .now() + timeout) {
                    invalidate(id, error: AppIntentBridgeError(
                        code: "TIMEOUT", message: "The App Intent timed out waiting for JavaScript.", details: nil))
                }
                deliver(id)
            }
        } onCancel: {
            invalidate(id, error: CancellationError())
        }
    }

    private static func hasRuntime() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return currentInstance != nil
    }

    private static func deliver(_ id: String) {
        DispatchQueue.main.async {
            lock.lock()
            guard ready, let module = currentInstance, var request = requests[id], request.ownerID == nil else {
                lock.unlock()
                return
            }
            request.ownerID = ObjectIdentifier(module)
            request.owner = module
            requests[id] = request
            lock.unlock()
            module.sendEvent("onIntent", [
                "name": request.name, "id": id, "parameters": request.parameters,
            ])
        }
    }

    @discardableResult
    private static func finish(_ id: String, result: Result<[String: Any], Error>, module: ExpoAppIntentsModule) -> Bool {
        lock.lock()
        guard let request = requests[id], request.ownerID == ObjectIdentifier(module) else {
            lock.unlock()
            return false
        }
        requests.removeValue(forKey: id)
        lock.unlock()

        request.continuation.resume(with: result)
        return true
    }

    private static func invalidate(_ id: String, error: Error) {
        lock.lock()
        let request = requests.removeValue(forKey: id)
        let module = request?.owner
        lock.unlock()
        guard let request = request else { return }
        request.continuation.resume(throwing: error)
        if let module = module {
            DispatchQueue.main.async {
                module.sendEvent("onIntentCancelled", ["callId": id])
            }
        }
    }
}
