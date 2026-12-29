import Foundation

// Keys, IDs and ciphertext in this file are deterministic test fixtures.
private let device = "11111111-1111-1111-1111-111111111111"
private let ticket = "22222222-2222-2222-2222-222222222222"
private let challenge = "33333333-3333-3333-3333-333333333333"
private let clock: Int64 = 2_000_000_000_000
private let fixture: Object = [
    "origin": "https://whatsapp-bridge.test.chatgpt.site", "device": device,
    "key": Data(repeating: 7, count: 32).base64EncodedString(),
    "owner": "test-owner", "token": "fixture-only-token"
]

private func enrollment(_ changes: Object = [:]) throws -> Enrollment {
    let object = fixture.merging(changes) { _, next in next }
    return try Enrollment(JSONSerialization.data(withJSONObject: object))
}

private func reject<T>(_ test: () throws -> T, line: UInt = #line) {
    do {
        _ = try test()
        fatalError("Expected rejection at line \(line)")
    } catch {}
}

@main
struct TransportTests {
    static func main() throws {
        for origin in [
            "https://example.com", "https://chatgpt.site", "http://demo.chatgpt.site",
            "https://demo.chatgpt.site/", "https://demo.chatgpt.site?foo",
            "https://user@demo.chatgpt.site", "https://a.b.chatgpt.site:443",
            "https://-demo.chatgpt.site", "https://A.chatgpt.site", "https://demo.chatgpt.site\n",
        ] {
            reject { try enrollment(["origin": origin]) }
        }
        for invalid in [
            ["owner": "a,b"], ["token": "not-safe\r\nHeader: injected"], ["key": "AAAA"],
            ["device": "invalid"], ["unknown": "field"]
        ] {
            reject { try enrollment(invalid) }
        }
        let endpoint = try enrollment()
        let poll = try endpoint.seal("poll", ["time": clock, "challenge": challenge])
        let request = try endpoint.request("poll", poll)
        precondition(request.url?.absoluteString == "https://whatsapp-bridge.test.chatgpt.site/bridge/poll")
        precondition(request.value(forHTTPHeaderField: "OAI-Sites-Authorization") == "Bearer fixture-only-token")
        precondition(request.httpBody == poll && request.httpMethod == "POST")
        reject { try endpoint.request("other", poll) }
        reject { try endpoint.open("job", poll) }
        reject { try enrollment(["owner": "other"]).open("poll", poll) }
        reject { try enrollment(["device": challenge]).open("poll", poll) }
        reject { try enrollment(["key": Data(repeating: 9, count: 32).base64EncodedString()]).open("poll", poll) }
        reject { try endpoint.seal("job", ["data": String(repeating: "a", count: Enrollment.limit)]) }
        // Produced independently with Node createCipheriv, IV = 12 bytes of 0x01.
        let nodeJob = "AQEBAQEBAQEBAQEBDcPmwP7anizr9qhEA0NdXt+VcYY6uxl3PUcqAQOWDJnzgzmBrSK0sXNDeTrwU9+ovyrEM2yPznKTc5Y55xO0pJjWbwEs4BRCE3ojQshLb/Y27BdebKREXlhQbYTLuvMsbK545I/9Z7AYLQbAA9EmmjhP4QHhWD+hkpGxCatbq6pxPp985Tm191D7rGBecjHAPLdeY3ukbIQJ9kVDwEx4JrYvFAKIHiEk6vjZAlryDN4eLrg8mL0bszQ053y+Il9+4VI="
        let assignment = try endpoint.seal("assignment", ["challenge": challenge, "packet": nodeJob])
        var calls = 0
        let result = try endpoint.answer(assignment, challenge: challenge, now: { clock }) { request, due in
            calls += 1
            precondition(due == clock + 10_000)
            precondition(Set(request.keys) == ["op", "args", "deadline"])
            precondition(request["op"] as? String == "connection_status")
            return ["data": ["connected": false]]
        }
        let value = try endpoint.open("result", result)
        precondition(calls == 1 && value["ticket"] as? String == ticket)
        precondition(value["deadline"] as? Int64 == clock + 10_000)
        precondition((value["data"] as? Object)?["connected"] as? Bool == false)
        let blocked: (Object, Int64) throws -> Object = { _, _ in fatalError("Unexpected backend request") }
        reject { try endpoint.answer(assignment, challenge: device, now: { clock }, backend: blocked) }
        reject { try endpoint.answer(assignment, challenge: challenge, now: { clock + 10_000 }, backend: blocked) }
        reject { try endpoint.answer(assignment, challenge: challenge, now: { clock - 10_001 }, backend: blocked) }
        reject {
            try endpoint.answer(assignment, challenge: challenge, now: { clock }) { _, _ in
                ["error": "Unfiltered error from a subprocess"]
            }
        }
        func packet(_ op: String, _ args: Object) throws -> Data {
            let job = try endpoint.seal("job", [
                "ticket": ticket, "deadline": clock + 10_000, "op": op, "args": args,
            ])
            return try endpoint.seal("assignment", [
                "challenge": challenge, "packet": String(decoding: job, as: UTF8.self),
            ])
        }
        reject {
            try endpoint.answer(packet("send_sms", [:]), challenge: challenge, now: { clock }, backend: blocked)
        }
        let file = Data(repeating: 0xff, count: 512 * 1024).base64EncodedString()
        let upload = try packet("prepare_attachment", ["data": file])
        let failed = try endpoint.answer(upload, challenge: challenge, now: { clock }) { request, _ in
            precondition((request["args"] as? Object)?["data"] as? String == file)
            return ["error": "invalid_attachment"]
        }
        let decoded = try endpoint.open("result", failed)
        precondition(decoded["error"] as? String == "invalid_attachment")

        func read(_ text: String, limit: Int = 8, eof: Bool = false) throws -> Data {
            let pipe = Pipe()
            try pipe.fileHandleForWriting.write(contentsOf: Data(text.utf8))
            try pipe.fileHandleForWriting.close()
            return try readRecord(pipe.fileHandleForReading.fileDescriptor, limit: limit,
                                  deadline: Int64(Date().timeIntervalSince1970 * 1000) + 2000, eofAllowed: eof)
        }
        let line = try read("{}\n")
        let noLine = try read("{}", eof: true)
        precondition(line == Data("{}".utf8) && line == noLine)
        reject { try read("{}") }
        reject { try read("{}\n{}\n") }
        reject { try read("123456789\n") }
        print("Transport tests passed")
    }
}
