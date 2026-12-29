// Display the WhatsApp link challenge only in this local window. Its contents
// arrive on a private pipe, never a URL, file, pasteboard or log.
import AppKit
import CoreImage

final class LinkWindow: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let window = NSWindow(contentRect: NSRect(x:0,y:0,width:490,height:594),
        styleMask:[.titled,.closable,.miniaturizable], backing:.buffered, defer:false)
    let qr = NSImageView(frame: NSRect(x:65,y:125,width:360,height:360))
    var message: NSTextField!
    let process = Process()

    func label(_ text: String, y: CGFloat, height: CGFloat, size: CGFloat, bold: Bool = false) -> NSTextField {
        let field = NSTextField(wrappingLabelWithString: text)
        field.frame = NSRect(x:24,y:y,width:442,height:height)
        field.font = NSFont.systemFont(ofSize:size,weight:bold ? .semibold : .regular)
        field.alignment = .center
        window.contentView?.addSubview(field)
        return field
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "Link WhatsApp"
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.sharingType = .none
        _ = label("Link WhatsApp to this Mac", y:536,height:36,size:24,bold:true)
        _ = label("On your phone, open WhatsApp and choose\nSettings › Linked Devices › Link a Device.", y:483,height:50,size:16)
        qr.imageScaling = .scaleNone
        window.contentView?.addSubview(qr)
        message = label("Requesting your QR code…",y:83,height:33,size:15,bold:true)
        _ = label("Scanning starts a local archive of synced messages.\nKeep this window open until setup finishes.\nOnly scan this code with your own WhatsApp account.",y:9,height:66,size:14)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
        let pipe = Pipe()
        let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
        process.executableURL = root.appendingPathComponent("wacli")
        process.arguments = ["--store", root.appendingPathComponent("store").path,
                             "--events", "auth", "--history-days", "30", "--idle-exit", "12s"]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = pipe
        process.standardError = pipe
        do { try process.run() } catch { finish(false); return }
        DispatchQueue.global().async {
            let source = pipe.fileHandleForReading
            var pending = Data()
            while true {
                let chunk = source.availableData
                if chunk.isEmpty { break }
                pending.append(chunk)
                while let index = pending.firstIndex(of:10) {
                    let line = pending.prefix(upTo:index)
                    if line.count < 8192,
                        let json = try? JSONSerialization.jsonObject(with:line) as? [String:Any] {
                        if json["event"] as? String == "qr_code",
                           let data = json["data"] as? [String:Any], let code = data["code"] as? String {
                            DispatchQueue.main.async { self.showCode(code) }
                        }
                    }
                    pending.removeSubrange(...index)
                }
                if pending.count > 16384 { pending.removeAll() }
            }
            self.process.waitUntilExit()
            DispatchQueue.main.async { self.finish(self.process.terminationStatus == 0) }
        }
    }

    func showCode(_ code:String) {
        guard let generator = CIFilter(name:"CIQRCodeGenerator") else { return }
        generator.setValue(Data(code.utf8), forKey:"inputMessage")
        generator.setValue("M", forKey:"inputCorrectionLevel")
        guard let output = generator.outputImage else { return }
        let factor = floor(320/output.extent.width)
        let image = output.transformed(by:CGAffineTransform(scaleX:factor,y:factor))
        guard let bitmap = CIContext().createCGImage(image,from:image.extent) else { return }
        let size = image.extent.size
        qr.wantsLayer = true
        qr.layer?.backgroundColor = NSColor.white.cgColor
        qr.image = NSImage(cgImage:bitmap,size:size)
        message.stringValue = "Scan the code with your phone."
    }

    func finish(_ ok:Bool) {
        qr.image = NSImage(systemSymbolName:ok ? "checkmark.circle.fill" : "exclamationmark.circle", accessibilityDescription:nil)?
            .withSymbolConfiguration(.init(pointSize:70,weight:.medium))
        qr.contentTintColor = ok ? .systemGreen : .systemOrange
        message.stringValue = ok ? "Synced. Close this window to continue." : "Setup incomplete. Close this window and retry."
    }
    func windowWillClose(_ notification:Notification) {
        if process.isRunning { process.terminate() }
        NSApp.terminate(nil)
    }
}
let app = NSApplication.shared
let delegate = LinkWindow()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
