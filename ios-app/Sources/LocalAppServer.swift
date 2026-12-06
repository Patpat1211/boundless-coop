import Foundation
import Darwin

/// Embedded 127.0.0.1 HTTP + SSE Server inside the iPhone `.ipa` bundle.
/// Serves `WebBundle/` (`index.html`, `coop-app.js`, `nds.js`, `nds.wasm` with `application/wasm`),
/// streams `.nds` ROM from iPhone `Documents/` (auto-applying bundled `.bps` Co-op patch onto a cached copy),
/// manages Delta-compatible `.dsv`/`.sav` saves in `Documents/`, and bridges `NativeCoopCoordinator`.
final class LocalAppServer {
    let coordinator = NativeCoopCoordinator()
    private var listenFd: Int32 = -1
    private(set) var port: UInt16 = 41999
    private let sseLock = NSLock()
    private var sseFds: Set<Int32> = []

    private static let mimeTypes: [String: String] = [
        "html": "text/html; charset=utf-8",
        "js": "application/javascript; charset=utf-8",
        "mjs": "application/javascript; charset=utf-8",
        "css": "text/css; charset=utf-8",
        "json": "application/json; charset=utf-8",
        "wasm": "application/wasm",
        "png": "image/png",
        "bps": "application/octet-stream"
    ]

    init() {
        // Ensure Documents/ has a marker file immediately so "Boundless Co-op" folder is ALWAYS visible in iOS Files app!
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let readme = docs.appendingPathComponent("HUONG_DAN_BO_ROM_VAO_DAY.txt")
        if !FileManager.default.fileExists(atPath: readme.path) {
            let txt = "Bạn có thể chép file Boundless Black 2 v1.0.8.nds hoặc v1.0.9.nds và file .sav / .dsv vào thư mục này, hoặc bấm nút 'Chọn file .nds' ngay bên trong ứng dụng Boundless Co-op.\n"
            try? Data(txt.utf8).write(to: readme, options: .atomic)
        }
        coordinator.onEventForUi = { [weak self] ev, data in
            self?.broadcastSse(event: ev, data: data)
        }
        coordinator.startDiscoveryListener()
    }

    func start() throws -> URL {
        let fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else { throw NSError(domain: "LocalHTTP", code: 1) }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var boundPort: UInt16 = 41999
        var boundOk = false
        for candidate: UInt16 in [41999, 42000, 42001, 0] {
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = candidate.bigEndian
            inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr)
            let rc = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
            }
            if rc == 0 && listen(fd, 32) == 0 {
                var actual = sockaddr_in()
                var len = socklen_t(MemoryLayout<sockaddr_in>.size)
                _ = withUnsafeMutablePointer(to: &actual) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
                }
                boundPort = UInt16(bigEndian: actual.sin_port)
                boundOk = true
                break
            }
        }
        guard boundOk else { close(fd); throw NSError(domain: "LocalHTTP", code: 2) }
        self.listenFd = fd
        self.port = boundPort

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let self = self, self.listenFd == fd {
                var cAddr = sockaddr_in()
                var cLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let cfd = withUnsafeMutablePointer(to: &cAddr) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { accept(fd, $0, &cLen) }
                }
                if cfd < 0 { break }
                var one: Int32 = 1
                setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
                setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
                DispatchQueue.global(qos: .userInitiated).async {
                    self.handleHttpClient(fd: cfd)
                }
            }
        }
        return URL(string: "http://127.0.0.1:\(boundPort)/")!
    }

    private var documentsDir: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    private var cachesDir: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    }

    private var saveFileURL: URL {
        documentsDir.appendingPathComponent("BoundlessBlack2.dsv")
    }

    private func handleHttpClient(fd: Int32) {
        guard let req = readHttpRequest(fd: fd) else { close(fd); return }
        let comps = URLComponents(string: "http://127.0.0.1\(req.target)")
        let path = comps?.path ?? "/"
        let query = Dictionary(uniqueKeysWithValues: (comps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })

        // 1. SSE Event Stream
        if path == "/api/events" {
            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n"
            sendAll(fd: fd, Data(hdr.utf8))
            let initPayload: [String: Any] = [
                "profileId": "iPhone",
                "defaultP2pPort": 7777,
                "endpoints": RoomCodeCodec.listNetworkEndpoints(port: coordinator.currentHostPort ?? 7777),
                "lanRooms": coordinator.getDiscoveredRooms(),
                "connected": coordinator.clientConnected,
                "hosting": coordinator.isHosting,
                "roomState": coordinator.latestRoomState ?? NSNull()
            ]
            if let d = try? JSONSerialization.data(withJSONObject: initPayload), let s = String(data: d, encoding: .utf8) {
                sendAll(fd: fd, Data("event: init\ndata: \(s)\n\n".utf8))
            }
            sseLock.lock()
            sseFds.insert(fd)
            sseLock.unlock()
            // Hold open until peer closes
            var tmp = [UInt8](repeating: 0, count: 64)
            while Darwin.recv(fd, &tmp, tmp.count, 0) > 0 {}
            sseLock.lock()
            sseFds.remove(fd)
            sseLock.unlock()
            close(fd)
            return
        }

        defer { close(fd) }

        if path == "/api/network-info" && req.method == "GET" {
            let p = UInt16(query["port"] ?? "") ?? coordinator.currentHostPort ?? 7777
            let hPort: Any = coordinator.currentHostPort.map { Int($0) } ?? NSNull()
            sendJsonResponse(fd: fd, status: 200, obj: [
                "profileId": UIDeviceNameHelper.shortName(),
                "hosting": coordinator.isHosting,
                "hostPort": hPort,
                "endpoints": RoomCodeCodec.listNetworkEndpoints(port: p),
                "lanRooms": coordinator.getDiscoveredRooms(),
                "zoneNames": [:]
            ])
            return
        }

        if path == "/api/rom-meta" && req.method == "GET" {
            let useRaw = (query["raw"] == "1")
            let useVi = (query["lang"] != "en")
            guard let prepared = resolvePreparedRom(useRaw: useRaw, useVi: useVi) else {
                sendJsonResponse(fd: fd, status: 404, obj: ["ok": false, "error": "NO_LOCAL_ROM"])
                return
            }
            sendJsonResponse(fd: fd, status: 200, obj: [
                "ok": true,
                "name": prepared.displayName,
                "fileSize": prepared.fileSize,
                "bootSize": prepared.bootSize,
                "mode": prepared.mode,
                "romVersion": prepared.romVersion
            ])
            return
        }

        if path == "/api/rom-chunk" && req.method == "GET" {
            let useRaw = (query["raw"] == "1")
            let useVi = (query["lang"] != "en")
            guard let prepared = resolvePreparedRom(useRaw: useRaw, useVi: useVi),
                  let handle = try? FileHandle(forReadingFrom: prepared.url) else {
                sendRawResponse(fd: fd, status: "404 Not Found", mime: "text/plain", body: Data())
                return
            }
            defer { try? handle.close() }
            let offset = UInt64(query["offset"] ?? "0") ?? 0
            let reqLen = Int(query["length"] ?? "16777216") ?? 16_777_216
            let maxAvail = offset < UInt64(prepared.bootSize) ? Int(UInt64(prepared.bootSize) - offset) : 0
            let actualLen = max(0, min(reqLen, maxAvail))
            if actualLen == 0 {
                sendRawResponse(fd: fd, status: "200 OK", mime: "application/octet-stream", body: Data())
                return
            }
            try? handle.seek(toOffset: offset)
            let chunk = handle.readData(ofLength: actualLen)
            sendRawResponse(fd: fd, status: "200 OK", mime: "application/octet-stream", body: chunk)
            return
        }

        if path == "/api/rom-sprite" && req.method == "GET" {
            let btxIdx = Int(query["btx"] ?? "-1") ?? -1
            let files = (try? FileManager.default.contentsOfDirectory(at: documentsDir, includingPropertiesForKeys: nil)) ?? []
            if btxIdx >= 0,
               let ndsUrl = files.first(where: { $0.pathExtension.lowercased() == "nds" }),
               let btxData = RomAndSaveUtils.readOverworldBtxSprite(sourceURL: ndsUrl, btxIndex: btxIdx) {
                sendRawResponse(
                    fd: fd,
                    status: "200 OK",
                    mime: "application/octet-stream",
                    body: btxData,
                    extraHeaders: ["Cache-Control: public, max-age=86400"]
                )
            } else {
                sendRawResponse(fd: fd, status: "404 Not Found", mime: "text/plain", body: Data())
            }
            return
        }

        if path == "/api/rom-battle-back" && req.method == "GET" {
            let gender = (query["gender"] == "1") ? 1 : 0
            let files = (try? FileManager.default.contentsOfDirectory(at: documentsDir, includingPropertiesForKeys: nil)) ?? []
            if let ndsUrl = files.first(where: { $0.pathExtension.lowercased() == "nds" }),
               let packed = RomAndSaveUtils.readBattleTrainerBackSprite(sourceURL: ndsUrl, gender: gender) {
                sendRawResponse(
                    fd: fd,
                    status: "200 OK",
                    mime: "application/octet-stream",
                    body: packed,
                    extraHeaders: ["Cache-Control: public, max-age=86400"]
                )
            } else {
                sendRawResponse(fd: fd, status: "404 Not Found", mime: "text/plain", body: Data())
            }
            return
        }

        if path == "/api/local-rom" && req.method == "GET" {
            guard let prepared = resolvePreparedRom() else {
                sendJsonResponse(fd: fd, status: 404, obj: ["error": "Chưa có file .nds trong ứng dụng. Hãy bấm Chọn file .nds!"])
                return
            }
            streamFileResponse(fd: fd, fileURL: prepared.url, mime: "application/octet-stream", extraHeaders: ["X-Rom-Mode: \(prepared.mode)"])
            return
        }

        if path == "/api/save" && req.method == "GET" {
            // Also check if user dropped any .dsv or .sav into Documents/ via Files.app!
            var targetSave = saveFileURL
            if !FileManager.default.fileExists(atPath: targetSave.path) {
                let files = (try? FileManager.default.contentsOfDirectory(at: documentsDir, includingPropertiesForKeys: nil)) ?? []
                if let existing = files.first(where: { ["dsv", "sav"].contains($0.pathExtension.lowercased()) }) {
                    targetSave = existing
                }
            }
            guard let rawData = try? Data(contentsOf: targetSave) else {
                sendRawResponse(fd: fd, status: "204 No Content", mime: "text/plain", body: Data())
                return
            }
            let fmt = query["format"] ?? "dsv"
            let outData = fmt == "sav" ? RomAndSaveUtils.dsvToSav(rawData) : RomAndSaveUtils.savToDsv(rawData)
            let disp = "Content-Disposition: attachment; filename=\"BoundlessBlack2.\(fmt == "sav" ? "sav" : "dsv")\""
            sendRawResponse(fd: fd, status: "200 OK", mime: "application/octet-stream", body: outData, extraHeaders: [disp])
            return
        }

        if path == "/api/save" && req.method == "POST" {
            guard req.body.count >= 524_288 else {
                sendJsonResponse(fd: fd, status: 400, obj: ["ok": false, "error": "INVALID_SAVE_SIZE"])
                return
            }
            let dsv = RomAndSaveUtils.savToDsv(req.body)
            let sav = RomAndSaveUtils.dsvToSav(dsv)
            try? dsv.write(to: saveFileURL, options: .atomic)
            try? sav.write(to: documentsDir.appendingPathComponent("BoundlessBlack2.sav"), options: .atomic)
            sendJsonResponse(fd: fd, status: 200, obj: ["ok": true, "sha256": RomAndSaveUtils.sha256Hex(data: sav), "bytes": dsv.count])
            return
        }

        if path == "/api/room/host" && req.method == "POST" {
            let body = (try? JSONSerialization.jsonObject(with: req.body) as? [String: Any]) ?? [:]
            let pName = (body["playerName"] as? String) ?? "Host"
            let rName = (body["roomName"] as? String) ?? "Phòng \(pName)"
            let pPort = UInt16((body["port"] as? Int) ?? 7777)
            do {
                let res = try coordinator.startHosting(roomName: rName, playerName: pName, port: pPort)
                sendJsonResponse(fd: fd, status: 200, obj: ["ok": true, "host": res.hostInfo, "welcome": res.welcome])
            } catch {
                sendJsonResponse(fd: fd, status: 400, obj: ["ok": false, "error": error.localizedDescription])
            }
            return
        }

        if path == "/api/room/join" && req.method == "POST" {
            let body = (try? JSONSerialization.jsonObject(with: req.body) as? [String: Any]) ?? [:]
            let pName = (body["playerName"] as? String) ?? "Guest"
            let code = (body["codeOrEndpoint"] as? String) ?? ""
            do {
                let w = try coordinator.connectClient(playerName: pName, codeOrEndpoint: code)
                sendJsonResponse(fd: fd, status: 200, obj: ["ok": true, "welcome": w, "target": "\(coordinator.targetHost):\(coordinator.targetPort)"])
            } catch {
                sendJsonResponse(fd: fd, status: 400, obj: ["ok": false, "code": "CONNECT_FAILED", "error": error.localizedDescription])
            }
            return
        }

        if path == "/api/room/leave" && req.method == "POST" {
            coordinator.leaveAll()
            sendJsonResponse(fd: fd, status: 200, obj: ["ok": true])
            return
        }

        if path == "/api/room/send" && req.method == "POST" {
            let body = (try? JSONSerialization.jsonObject(with: req.body) as? [String: Any]) ?? [:]
            let ok = coordinator.clientSend(body)
            sendJsonResponse(fd: fd, status: 200, obj: ["ok": ok])
            return
        }

        if path == "/api/battle/commit-save" && req.method == "POST" {
            let body = (try? JSONSerialization.jsonObject(with: req.body) as? [String: Any]) ?? [:]
            let bId = (body["battleId"] as? String) ?? "BTL"
            if let b64 = body["dsvBase64"] as? String, let raw = Data(base64Encoded: b64) {
                let dsv = RomAndSaveUtils.savToDsv(raw)
                let sav = RomAndSaveUtils.dsvToSav(dsv)
                try? dsv.write(to: saveFileURL, options: .atomic)
                try? sav.write(to: documentsDir.appendingPathComponent("BoundlessBlack2.sav"), options: .atomic)
                let sha = RomAndSaveUtils.sha256Hex(data: sav)
                _ = coordinator.clientSend(["type": "BATTLE_SAVE_COMMITTED", "battleId": bId, "sha256": sha])
                sendJsonResponse(fd: fd, status: 200, obj: ["ok": true, "postApplySha256": sha])
                return
            }
            sendJsonResponse(fd: fd, status: 400, obj: ["ok": false, "error": "MISSING_DSV"])
            return
        }

        // Static files from WebBundle inside .ipa
        let relPath = path == "/" ? "index.html" : String(path.dropFirst())
        if let bundleRoot = Bundle.main.resourceURL?.appendingPathComponent("WebBundle") {
            let fileURL = bundleRoot.appendingPathComponent(relPath).standardizedFileURL
            if fileURL.path.hasPrefix(bundleRoot.standardizedFileURL.path),
               FileManager.default.fileExists(atPath: fileURL.path) {
                let ext = fileURL.pathExtension.lowercased()
                let mime = Self.mimeTypes[ext] ?? "application/octet-stream"
                streamFileResponse(fd: fd, fileURL: fileURL, mime: mime)
                return
            }
        }

        sendRawResponse(fd: fd, status: "404 Not Found", mime: "text/plain", body: Data("Not Found".utf8))
    }

    func broadcastSse(event: String, data: [String: Any]) {
        // Suppress noisy LAN discovery beacons during active Co-op battle snapshot/lockstep traffic
        if event == "lan_rooms" && coordinator.inActiveBattle { return }
        sseLock.lock()
        let targets = Array(sseFds)
        sseLock.unlock()
        guard !targets.isEmpty else { return }
        guard let json = try? JSONSerialization.data(withJSONObject: data),
              let str = String(data: json, encoding: .utf8) else { return }
        let msg = Data("event: \(event)\ndata: \(str)\n\n".utf8)
        var deadFds: [Int32] = []
        for fd in targets {
            if !sendAllChecked(fd: fd, msg) {
                deadFds.append(fd)
            }
        }
        if !deadFds.isEmpty {
            sseLock.lock()
            for dfd in deadFds { sseFds.remove(dfd) }
            sseLock.unlock()
        }
    }

    // MARK: - Minimal HTTP Parser & Writers

    private struct HttpReq {
        let method: String
        let target: String
        let body: Data
    }

    private func readHttpRequest(fd: Int32) -> HttpReq? {
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 16384)
        let sep = Data("\r\n\r\n".utf8)
        var headerEnd: Int? = nil

        while headerEnd == nil {
            let n = Darwin.recv(fd, &buf, buf.count, 0)
            if n <= 0 { return nil }
            data.append(buf, count: n)
            if let r = data.range(of: sep) {
                headerEnd = r.upperBound
            }
            if data.count > 65536 && headerEnd == nil { return nil }
        }

        let hEnd = headerEnd!
        guard let hStr = String(data: data.subdata(in: 0..<(hEnd - 4)), encoding: .utf8) else { return nil }
        let lines = hStr.components(separatedBy: "\r\n")
        guard let reqLine = lines.first else { return nil }
        let parts = reqLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }
        let method = String(parts[0])
        let target = String(parts[1])

        var contentLength = 0
        for line in lines.dropFirst() {
            if line.lowercased().hasPrefix("content-length:") {
                let val = line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)
                contentLength = Int(val) ?? 0
            }
        }

        var body = data.subdata(in: hEnd..<data.count)
        while body.count < contentLength {
            let n = Darwin.recv(fd, &buf, min(buf.count, contentLength - body.count), 0)
            if n <= 0 { break }
            body.append(buf, count: n)
        }
        return HttpReq(method: method, target: target, body: body)
    }

    private func sendJsonResponse(fd: Int32, status: Int, obj: [String: Any]) {
        let body = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
        let statusText = status == 200 ? "200 OK" : "\(status) Error"
        sendRawResponse(fd: fd, status: statusText, mime: "application/json", body: body)
    }

    private func sendRawResponse(fd: Int32, status: String, mime: String, body: Data, extraHeaders: [String] = []) {
        var hdr = "HTTP/1.1 \(status)\r\nContent-Type: \(mime)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n"
        for h in extraHeaders { hdr += "\(h)\r\n" }
        hdr += "\r\n"
        sendAll(fd: fd, Data(hdr.utf8))
        if !body.isEmpty { sendAll(fd: fd, body) }
    }

    private func streamFileResponse(fd: Int32, fileURL: URL, mime: String, extraHeaders: [String] = []) {
        guard let attr = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
              let size = attr[.size] as? UInt64,
              let handle = try? FileHandle(forReadingFrom: fileURL) else {
            sendRawResponse(fd: fd, status: "404 Not Found", mime: "text/plain", body: Data())
            return
        }
        defer { try? handle.close() }
        var hdr = "HTTP/1.1 200 OK\r\nContent-Type: \(mime)\r\nContent-Length: \(size)\r\nConnection: close\r\n"
        for h in extraHeaders { hdr += "\(h)\r\n" }
        hdr += "\r\n"
        sendAll(fd: fd, Data(hdr.utf8))

        while autoreleasepool(invoking: {
            let chunk = handle.readData(ofLength: 1024 * 1024)
            if chunk.isEmpty { return false }
            sendAll(fd: fd, chunk)
            return true
        }) {}
    }

    private struct PreparedRomInfo {
        let url: URL
        let displayName: String
        let fileSize: Int
        let bootSize: Int
        let mode: String
        let romVersion: String
    }

    private let romPrepLock = NSLock()
    private var cachedPrepared: (sig: String, info: PreparedRomInfo)? = nil

    func invalidateRomCache() {
        romPrepLock.lock()
        cachedPrepared = nil
        romPrepLock.unlock()
    }

    private func resolvePreparedRom(useRaw: Bool = false, useVi: Bool = true) -> PreparedRomInfo? {
        romPrepLock.lock()
        defer { romPrepLock.unlock() }

        let files = (try? FileManager.default.contentsOfDirectory(at: documentsDir, includingPropertiesForKeys: nil)) ?? []
        guard let ndsUrl = files.first(where: { $0.pathExtension.lowercased() == "nds" }),
              let srcAttr = try? FileManager.default.attributesOfItem(atPath: ndsUrl.path),
              let srcSize = srcAttr[.size] as? UInt64 else {
            cachedPrepared = nil
            return nil
        }

        let srcMtime = Int(((srcAttr[.modificationDate] as? Date) ?? Date(timeIntervalSince1970: 0)).timeIntervalSince1970)
        let romVer = RomAndSaveUtils.readRomVersionTag(sourceURL: ndsUrl)
        let sig = "\(ndsUrl.lastPathComponent)|\(srcSize)|\(srcMtime)|\(romVer)|\(useRaw ? "raw" : "coop")|\(useVi ? "vi" : "en")|v260"

        // RAM fast-path: 0.001ms lookup for every /api/rom-chunk call!
        if let hit = cachedPrepared, hit.sig == sig, FileManager.default.fileExists(atPath: hit.info.url.path) {
            return hit.info
        }

        let patchDir = Bundle.main.resourceURL?.appendingPathComponent("WebBundle/patches")
        let vpackUrl = patchDir?.appendingPathComponent("boundless-black-2-vi.vpack")
        let coopV8 = patchDir?.appendingPathComponent("boundless-black-2-v1.0.8-coop.vpack")
        let coopV9 = patchDir?.appendingPathComponent("boundless-black-2-v1.0.9-coop.vpack")
        let result = RomAndSaveUtils.prepareLocalizedRom(
            sourceURL: ndsUrl,
            cacheDir: cachesDir,
            useCoop: !useRaw,
            useVietnamese: useVi,
            vpackURL: vpackUrl,
            coopVpackV108: coopV8,
            coopVpackV109: coopV9
        )
        let serveUrl = result.url
        let mode = result.mode

        guard let attr = try? FileManager.default.attributesOfItem(atPath: serveUrl.path),
              let fSizeU64 = attr[.size] as? UInt64 else {
            return nil
        }
        // Always serve FULL untrimmed ROM size (exact power-of-2 512 MiB) so DeSmuME Slot-1/DSi never truncates!
        let fileSize = Int(fSizeU64)
        let bootSize = fileSize

        let cleanBaseName = ndsUrl.deletingPathExtension().lastPathComponent
        let tag = [useRaw ? "ROM gốc" : "Co-op", useVi ? "Tiếng Việt" : nil].compactMap { $0 }.joined(separator: " · ")
        let info = PreparedRomInfo(
            url: serveUrl,
            displayName: "\(cleanBaseName) (\(tag))",
            fileSize: fileSize,
            bootSize: bootSize,
            mode: mode,
            romVersion: romVer
        )
        cachedPrepared = (sig, info)
        return info
    }

    private func sendAll(fd: Int32, _ data: Data) {
        _ = sendAllChecked(fd: fd, data)
    }

    private func sendAllChecked(fd: Int32, _ data: Data) -> Bool {
        var ok = true
        data.withUnsafeBytes { raw in
            guard let ptr = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            var sent = 0
            while sent < raw.count {
                let n = Darwin.send(fd, ptr + sent, raw.count - sent, 0)
                if n > 0 {
                    sent += n
                } else if n < 0 && (errno == EINTR || errno == EAGAIN) {
                    usleep(1000)
                    continue
                } else {
                    ok = false
                    break
                }
            }
        }
        return ok
    }
}

enum UIDeviceNameHelper {
    static func shortName() -> String {
        "Trainer"
    }
}
