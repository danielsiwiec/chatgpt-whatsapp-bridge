// The relay credentials stay inside this helper. Only an authenticated job's
// operation, arguments and deadline cross the pipes to the local backend.
import CryptoKit
import Foundation
import Security
import SystemConfiguration

typealias Object = [String: Any]
enum TransportError: Error { case invalid, unavailable, backendDisconnected }

private func decode(_ data: Data) throws -> Object {
    guard let fields = try JSONSerialization.jsonObject(with: data) as? Object
    else { throw TransportError.invalid }
    return fields
}

private func uuid(_ string: String) -> Bool {
    UUID(uuidString: string)?.uuidString.lowercased() == string
}

private func millis() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

struct Enrollment {
    let origin: URL
    private let owner: String
    private let device: String
    private let token: String
    private let key: SymmetricKey

    static let limit = 1_150_000
    static let assignmentLimit = 2_150_000  // base64-encoded nested envelope
    private static let operations: Set<String> = [
        "connection_status", "recent_messages", "find_conversations", "conversation_history",
        "unread_messages", "search_whatsapp", "read_attachment", "prepare_attachment",
        "send_attachment", "prepare_whatsapp", "send_whatsapp", "await_reply", "poll_reply"
    ]

    init(_ raw: Data) throws {
        let e = try decode(raw)
        guard Set(e.keys) == ["origin", "owner", "token", "device", "key"],
            let site = e["origin"] as? String, site.utf8.count <= 261,
            site.range(of: #"\Ahttps://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+chatgpt\.site\z"#,
                       options: .regularExpression) != nil,
            let origin = URL(string: site),
            let owner = e["owner"] as? String, (1...256).contains(owner.utf8.count),
            owner.utf8.allSatisfy({ (33...126).contains($0) && $0 != 44 }),
            let token = e["token"] as? String, (16...8192).contains(token.utf8.count),
            token.utf8.allSatisfy({ (33...126).contains($0) }),
            let device = e["device"] as? String, uuid(device),
            let encoded = e["key"] as? String, let bytes = Data(base64Encoded: encoded),
            bytes.count == 32, bytes.base64EncodedString() == encoded
        else { throw TransportError.invalid }
        self.origin = origin
        self.owner = owner
        self.device = device
        self.token = token
        key = SymmetricKey(data: bytes)
    }

    func request(_ path: String, _ body: Data) throws -> URLRequest {
        guard path == "poll" || path == "result" else { throw TransportError.invalid }
        let url = origin.appendingPathComponent("bridge").appendingPathComponent(path)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("text/plain", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer " + token, forHTTPHeaderField: "OAI-Sites-Authorization")
        return request
    }

    private func tag(_ kind: String) -> Data { Data(("whatsapp-bridge/1/" + kind).utf8) }

    func seal(_ kind: String, _ fields: Object) throws -> Data {
        var value = fields
        value["owner"] = owner
        value["device"] = device
        let data = try JSONSerialization.data(withJSONObject: value, options: .withoutEscapingSlashes)
        guard data.count <= (kind == "assignment" ? 1_600_000 : Self.limit),
            let packet = try AES.GCM.seal(data, using: key, authenticating: tag(kind)).combined
        else { throw TransportError.invalid }
        return packet.base64EncodedData()
    }

    func open(_ kind: String, _ packet: Data) throws -> Object {
        guard packet.count <= (kind == "assignment" ? Self.assignmentLimit : 1_600_000),
            let raw = Data(base64Encoded: packet)
        else { throw TransportError.invalid }
        let box = try AES.GCM.SealedBox(combined: raw)
        let data = try AES.GCM.open(box, using: key, authenticating: tag(kind))
        guard data.count <= (kind == "assignment" ? 1_600_000 : Self.limit)
        else { throw TransportError.invalid }
        let value = try decode(data)
        guard value["owner"] as? String == owner, value["device"] as? String == device
        else { throw TransportError.invalid }
        return value
    }

    func answer(_ packet: Data, challenge: String, now: () -> Int64,
                backend: (Object, Int64) throws -> Object) throws -> Data {
        let assignment = try open("assignment", packet)
        guard assignment["challenge"] as? String == challenge,
            let inner = assignment["packet"] as? String
        else { throw TransportError.invalid }
        let job = try open("job", Data(inner.utf8))
        let start = now()
        guard let ticket = job["ticket"] as? String, uuid(ticket),
            let deadline = job["deadline"] as? Int64,
            deadline > start + 500, deadline <= start + 20_000,
            let op = job["op"] as? String, Self.operations.contains(op),
            let args = job["args"] as? Object
        else { throw TransportError.invalid }
        let reply = try backend(["op": op, "args": args, "deadline": deadline], deadline)
        guard now() < deadline, reply.count == 1 else { throw TransportError.invalid }
        var result: Object = ["ticket": ticket, "deadline": deadline]
        if let data = reply["data"] as? Object {
            result["data"] = data
        } else if let error = reply["error"] as? String,
            error.range(of: #"\A[a-z][a-z0-9_]{0,95}\z"#, options: .regularExpression) != nil {
            result["error"] = error
        } else {
            throw TransportError.invalid
        }
        return try seal("result", result)
    }
}

private func keychainItem() -> Object {
    [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "local.chatgpt.whatsapp.bridge.v1",
        kSecAttrAccount as String: "device",
        kSecAttrSynchronizable as String: false
    ]
}

private func load() throws -> Enrollment {
    var query = keychainItem()
    query[kSecReturnData as String] = true
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
        let raw = item as? Data
    else { throw TransportError.unavailable }
    return try Enrollment(raw)
}

private func pipe(_ fd: Int32) -> Bool {
    var info = stat()
    guard fstat(fd, &info) == 0 else { return false }
    let type = info.st_mode & S_IFMT
    return type == S_IFIFO || type == S_IFSOCK
}

// There is exactly one outstanding request. On timeout or a framing error,
// terminate the channel so a stale answer can never satisfy the next job.
func readRecord(_ fd: Int32, limit: Int, deadline: Int64, eofAllowed: Bool = false) throws -> Data {
    var data = Data()
    var buf = [UInt8](repeating: 0, count: 16_384)
    while data.count <= limit {
        let left = deadline - millis()
        guard left > 0 else { break }
        var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let ready = Darwin.poll(&event, 1, Int32(clamping: left))
        if ready < 0 && errno == EINTR { continue }
        guard ready > 0 else { break }
        let count = Darwin.read(fd, &buf, buf.count)
        if count < 0 && errno == EINTR { continue }
        if count == 0 && eofAllowed && !data.isEmpty { return data }
        guard count > 0 else { break }
        if let end = buf[..<count].firstIndex(of: 10) {
            guard end == count - 1, data.count + end <= limit else { break }
            data.append(contentsOf: buf[..<end])
            return data
        }
        data.append(contentsOf: buf[..<count])
    }
    throw TransportError.backendDisconnected
}

private func enroll() throws {
    guard pipe(STDIN_FILENO) else { throw TransportError.invalid }
    let raw = try readRecord(STDIN_FILENO, limit: 16_384, deadline: millis() + 30_000, eofAllowed: true)
    _ = try Enrollment(raw)
    var item = keychainItem()
    item[kSecValueData as String] = raw
    // SecItemAdd fails for a duplicate, preserving the original enrollment.
    guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw TransportError.unavailable }
}

private func local(_ job: Object, _ deadline: Int64) throws -> Object {
    var data = try JSONSerialization.data(withJSONObject: job, options: .withoutEscapingSlashes)
    data.append(10)
    do {
        try FileHandle.standardOutput.write(contentsOf: data)
        return try decode(readRecord(STDIN_FILENO, limit: Enrollment.limit, deadline: deadline))
    } catch { throw TransportError.backendDisconnected }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

private func post(_ session: URLSession, _ request: URLRequest, poll: Bool) async throws -> Data? {
    let (stream, response) = try await session.bytes(for: request)
    guard let http = response as? HTTPURLResponse else { throw TransportError.invalid }
    if http.statusCode == 204 { return nil }
    guard poll, http.statusCode == 200, response.expectedContentLength <= Enrollment.assignmentLimit
    else { throw TransportError.unavailable }
    var data = Data()
    for try await byte in stream {
        guard data.count < Enrollment.assignmentLimit else { throw TransportError.invalid }
        data.append(byte)
    }
    return data
}

private func ownerActive() -> Bool {
    var uid: uid_t = 0
    return SCDynamicStoreCopyConsoleUser(nil, &uid, nil) != nil && uid == geteuid()
}

private func run(_ endpoint: Enrollment) async throws {
    guard pipe(STDIN_FILENO), pipe(STDOUT_FILENO) else { throw TransportError.invalid }
    let parent = getppid()
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.urlCredentialStorage = nil
    config.httpCookieStorage = nil
    config.timeoutIntervalForRequest = 26
    config.timeoutIntervalForResource = 28
    let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    var failures = 0
    while parent > 1 && getppid() == parent {
        guard ownerActive() else {
            try await Task.sleep(nanoseconds: 5_000_000_000)
            continue
        }
        do {
            let challenge = UUID().uuidString.lowercased()
            let poll = try endpoint.seal("poll", ["challenge": challenge, "time": millis()])
            let start = ProcessInfo.processInfo.systemUptime
            if let packet = try await post(session, endpoint.request("poll", poll), poll: true) {
                guard getppid() == parent, ownerActive() else { throw TransportError.unavailable }
                let result = try endpoint.answer(packet, challenge: challenge, now: millis, backend: local)
                _ = try await post(session, endpoint.request("result", result), poll: false)
            } else if ProcessInfo.processInfo.systemUptime - start < 5 {
                try await Task.sleep(nanoseconds: 3_000_000_000)
            }
            failures = 0
        } catch TransportError.backendDisconnected {
            throw TransportError.backendDisconnected
        } catch {
            // A lost result is uncertain. Never replay a job or log its contents.
            failures = min(failures + 1, 6)
            try await Task.sleep(nanoseconds: UInt64(min(60, 1 << failures)) * 1_000_000_000)
        }
    }
}

#if !TESTING
@main
struct Transport {
    static func main() async {
        signal(SIGPIPE, SIG_IGN)
        do {
            guard CommandLine.arguments.count == 2 else { throw TransportError.invalid }
            switch CommandLine.arguments[1] {
            case "enroll": try enroll()
            case "status":
                _ = try load()
                print("Enrolled")
            case "run": try await run(load())
            default: throw TransportError.invalid
            }
        } catch {
            try? FileHandle.standardError.write(contentsOf: Data("WhatsApp transport unavailable.\n".utf8))
            exit(1)
        }
    }
}
#endif
