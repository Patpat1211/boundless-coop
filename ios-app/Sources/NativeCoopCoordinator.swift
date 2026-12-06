import Foundation
import Darwin

/// Native POSIX TCP Room Host + TCP Room Client + UDP Port 7778 LAN/VPN Auto-Discovery + Bonjour Trigger
/// Speaks the exact `bb2-coop-p2p-v1` JSON-line protocol so iPhone <-> iPhone and iPhone <-> PC interoperate seamlessly.
final class NativeCoopCoordinator: NSObject {
    static let protocolVersion = "bb2-coop-p2p-v1"
    static let maxPlayers = 3

    var onEventForUi: ((_ eventName: String, _ payload: [String: Any]) -> Void)?

    private let lock = NSLock()
    private let sendLock = NSLock()
    private var bonjourService: NetService?

    // Host state
    private var hostListenFd: Int32 = -1
    private var hostPort: UInt16 = 7777
    private var roomId: String = ""
    private var roomName: String = "Boundless Co-op"
    private var epoch: Int = 1
    private var seq: Int = 0
    private var beaconTimer: DispatchSourceTimer?
    private var udpBeaconFd: Int32 = -1

    struct HostMember {
        var playerId: String
        var playerToken: String
        var name: String
        var slot: Int?
        var role: String // "host" | "guest" | "waiting"
        var connected: Bool
        var inBackground: Bool
        var fd: Int32
        var overworld: [String: Any]
        var progression: [String: Any]
        var partySummary: [[String: Any]]
    }
    private var members: [String: HostMember] = [:]
    private var pendingInvite: [String: Any]?
    private var inviteResponses: [String: String] = [:]
    private var activeBattle: [String: Any]?
    private var battleSelections: [String: [String: Any]] = [:]
    private var battleStageLoaded: Set<String> = []
    private var battleLockstepReady: Set<String> = []
    private var battleTurnCommands: [Int: [String: [String: Any]]] = [:]
    private var capturedWildSlots: Set<Int> = []
    private var saveCommits: Set<String> = []

    // Client state
    private var clientFd: Int32 = -1
    private(set) var clientConnected: Bool = false
    private(set) var targetHost: String = ""
    private(set) var targetPort: UInt16 = 7777
    private var myPlayerId: String = "P-" + UUID().uuidString.prefix(6).uppercased()
    private var myPlayerToken: String?
    private var myPlayerName: String = "Trainer"
    private(set) var latestRoomState: [String: Any]?

    // UDP LAN discovery listener
    private var udpListenFd: Int32 = -1
    private var discoveredRooms: [String: [String: Any]] = [:]
    private var lastLanRoomsKey: String = ""
    private var cachedEndpoints: [[String: Any]] = []
    private var cachedEndpointsAt: TimeInterval = 0

    var isHosting: Bool { hostListenFd >= 0 }
    var currentHostPort: UInt16? { hostListenFd >= 0 ? hostPort : nil }
    var inActiveBattle: Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeBattle != nil
    }

    func startDiscoveryListener(port: UInt16 = 7778) {
        guard udpListenFd < 0 else { return }
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = INADDR_ANY.bigEndian

        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard bound == 0 else { close(fd); return }
        udpListenFd = fd

        DispatchQueue.global(qos: .utility).async { [weak self] in
            var buf = [UInt8](repeating: 0, count: 4096)
            while let self = self, self.udpListenFd >= 0 {
                var src = sockaddr_in()
                var srcLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let n = withUnsafeMutablePointer(to: &src) { sPtr in
                    sPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        recvfrom(fd, &buf, buf.count, 0, $0, &srcLen)
                    }
                }
                if n <= 0 { break }
                var hostBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var inAddr = src.sin_addr
                inet_ntop(AF_INET, &inAddr, &hostBuf, socklen_t(INET_ADDRSTRLEN))
                let senderIp = String(cString: hostBuf)

                if let obj = try? JSONSerialization.jsonObject(with: Data(buf[0..<n])) as? [String: Any],
                   (obj["type"] as? String) == "BB2_COOP_BEACON",
                   let rId = obj["roomId"] as? String,
                   let rPort = obj["port"] as? Int {
                    // Ignore our own host UDP broadcast so we never wake WKWebView SSE every beacon tick!
                    self.lock.lock()
                    let isOwnRoom = !self.roomId.isEmpty && rId == self.roomId
                    let inBattleNow = self.activeBattle != nil
                    if isOwnRoom || inBattleNow {
                        self.lock.unlock()
                        continue
                    }
                    var entry = obj
                    entry["connectEndpoint"] = "\(senderIp):\(rPort)"
                    entry["lastSeenAt"] = Date().timeIntervalSince1970 * 1000
                    self.discoveredRooms["\(rId)@\(senderIp):\(rPort)"] = entry
                    let list = self.activeDiscoveredRoomsUnlocked()
                    let key = list.map { "\($0["roomId"] ?? "")|\($0["connectEndpoint"] ?? "")|\($0["activePlayers"] ?? 0)|\($0["inBattle"] ?? false)" }.sorted().joined(separator: ";")
                    let changed = key != self.lastLanRoomsKey
                    if changed { self.lastLanRoomsKey = key }
                    self.lock.unlock()
                    if changed {
                        self.onEventForUi?("lan_rooms", ["rooms": list])
                    }
                }
            }
        }
    }

    func getDiscoveredRooms() -> [[String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        return activeDiscoveredRoomsUnlocked()
    }

    private func activeDiscoveredRoomsUnlocked() -> [[String: Any]] {
        let now = Date().timeIntervalSince1970 * 1000
        return discoveredRooms.values.filter { (now - (($0["lastSeenAt"] as? Double) ?? 0)) < 6500 }
    }

    // MARK: - Host Server

    func startHosting(roomName: String, playerName: String, port: UInt16) throws -> (hostInfo: [String: Any], welcome: [String: Any]) {
        leaveAll()

        let fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else { throw NSError(domain: "Coop", code: 500, userInfo: [NSLocalizedDescriptionKey: "socket() failed"]) }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = INADDR_ANY.bigEndian

        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard rc == 0, listen(fd, 8) == 0 else {
            close(fd)
            throw NSError(domain: "Coop", code: 500, userInfo: [NSLocalizedDescriptionKey: "Không thể mở cổng TCP \(port)"])
        }

        // Query bound port if 0
        var actualAddr = sockaddr_in()
        var actualLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &actualAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &actualLen) }
        }
        let actualPort = UInt16(bigEndian: actualAddr.sin_port)

        self.hostListenFd = fd
        self.hostPort = actualPort
        self.roomId = String(UUID().uuidString.prefix(8)).uppercased()
        self.roomName = roomName

        // Publish Bonjour service on main thread so iOS prompts Local Network permission cleanly
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.bonjourService?.stop()
            let svc = NetService(domain: "local.", type: "_boundlesscoop._tcp.", name: roomName, port: Int32(actualPort))
            svc.publish()
            self.bonjourService = svc
        }

        // Start low-power UDP broadcast beacon every 4.5s (paused during battle or when room is full -> saves iOS Wi-Fi radio heat!)
        startUdpBeacon(port: actualPort)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.hostAcceptLoop(listenFd: fd)
        }

        let welcome = try connectClient(playerName: playerName, codeOrEndpoint: "127.0.0.1:\(actualPort)", isLocalHost: true)
        let hostInfo: [String: Any] = [
            "roomId": self.roomId,
            "port": Int(actualPort),
            "endpoints": RoomCodeCodec.listNetworkEndpoints(port: actualPort)
        ]
        return (hostInfo, welcome)
    }

    private func startUdpBeacon(port: UInt16) {
        let ufd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard ufd >= 0 else { return }
        var yes: Int32 = 1
        setsockopt(ufd, SOL_SOCKET, SO_BROADCAST, &yes, socklen_t(MemoryLayout<Int32>.size))
        udpBeaconFd = ufd

        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 0.5, repeating: 4.5, leeway: .milliseconds(500))
        timer.setEventHandler { [weak self] in
            guard let self = self, self.udpBeaconFd >= 0 else { return }
            self.lock.lock()
            let activeCount = self.members.values.filter { $0.role != "waiting" && $0.connected }.count
            let inBattle = self.activeBattle != nil
            self.lock.unlock()
            // Skip broadcasting during active battle or when room is already full so Wi-Fi chip can enter low-power sleep!
            if inBattle || activeCount >= Self.maxPlayers { return }

            let now = Date().timeIntervalSince1970
            var endpoints = self.cachedEndpoints
            if endpoints.isEmpty || (now - self.cachedEndpointsAt) > 15.0 {
                endpoints = RoomCodeCodec.listNetworkEndpoints(port: port)
                self.cachedEndpoints = endpoints
                self.cachedEndpointsAt = now
            }

            for ep in endpoints {
                guard let ip = ep["ip"] as? String,
                      let bcast = ep["broadcast"] as? String,
                      let code = ep["roomCode"] as? String,
                      let kind = ep["kind"] as? String else { continue }
                let msg: [String: Any] = [
                    "type": "BB2_COOP_BEACON",
                    "protocolVersion": Self.protocolVersion,
                    "roomId": self.roomId,
                    "roomName": self.roomName,
                    "hostIp": ip,
                    "port": Int(port),
                    "roomCode": code,
                    "kind": kind,
                    "activePlayers": activeCount,
                    "maxPlayers": Self.maxPlayers,
                    "inBattle": inBattle
                ]
                if let data = try? JSONSerialization.data(withJSONObject: msg) {
                    self.sendUdpPacket(fd: self.udpBeaconFd, data: data, ip: bcast, port: 7778)
                }
            }
        }
        timer.resume()
        self.beaconTimer = timer
    }

    private func sendUdpPacket(fd: Int32, data: Data, ip: String, port: UInt16) {
        var dst = sockaddr_in()
        dst.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        dst.sin_family = sa_family_t(AF_INET)
        dst.sin_port = port.bigEndian
        guard inet_pton(AF_INET, ip, &dst.sin_addr) == 1 else { return }
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            _ = withUnsafePointer(to: &dst) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    sendto(fd, base, raw.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
    }

    private func hostAcceptLoop(listenFd: Int32) {
        while hostListenFd == listenFd {
            var cliAddr = sockaddr_in()
            var cliLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let cfd = withUnsafeMutablePointer(to: &cliAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { accept(listenFd, $0, &cliLen) }
            }
            if cfd < 0 { break }
            var one: Int32 = 1
            setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
            setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))

            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.handleHostConnection(fd: cfd)
            }
        }
    }

    private func handleHostConnection(fd: Int32) {
        var boundPlayerId: String?
        readJsonLines(fd: fd) { [weak self] msg in
            guard let self = self else { return }
            let mType = (msg["type"] as? String) ?? ""
            if mType == "HELLO" {
                boundPlayerId = self.processHostHello(fd: fd, msg: msg)
                return
            }
            if let pid = boundPlayerId {
                self.processHostMessage(from: pid, msg: msg)
            }
        }
        if let pid = boundPlayerId {
            lock.lock()
            if var m = members[pid], m.fd == fd {
                m.connected = false
                members[pid] = m
                abortBattleAndInviteForPlayerUnlocked(
                    pid: pid,
                    playerName: m.name,
                    code: "PEER_DISCONNECTED",
                    message: "\(m.name) bị mất kết nối giữa trận."
                )
                let snap = serializeRoomUnlocked()
                broadcastUnlocked(["type": "ROOM_SNAPSHOT", "reason": "player_disconnected", "room": snap])
            }
            lock.unlock()
        }
        close(fd)
    }

    private func promoteWaitingMembersUnlocked() {
        guard activeBattle == nil else { return }
        var used = Set(members.values.compactMap { ($0.role != "waiting" && $0.connected) ? $0.slot : nil })
        for (k, var m) in members where m.role == "waiting" && m.connected {
            if let freeSlot = (0..<Self.maxPlayers).first(where: { !used.contains($0) }) {
                m.role = "guest"
                m.slot = freeSlot
                members[k] = m
                used.insert(freeSlot)
            }
        }
    }

    private func abortBattleAndInviteForPlayerUnlocked(pid: String, playerName: String, code: String, message: String) {
        if let inv = pendingInvite,
           let initId = inv["initiatorId"] as? String,
           let eligible = inv["eligibleIds"] as? [String],
           (initId == pid || eligible.contains(pid)) {
            let invId = (inv["inviteId"] as? String) ?? ""
            pendingInvite = nil
            inviteResponses = [:]
            for tid in eligible where tid != pid {
                if let t = members[tid], t.connected && t.fd >= 0 {
                    writeJson(fd: t.fd, ["type": "BATTLE_INVITE_EXPIRED", "inviteId": invId])
                }
            }
            if initId != pid, let initM = members[initId], initM.connected && initM.fd >= 0 {
                writeJson(fd: initM.fd, ["type": "BATTLE_INVITE_ALL_DECLINED", "canFallbackSolo": true])
            }
        }
        if let b = activeBattle,
           let bId = b["battleId"] as? String,
           let parts = b["participants"] as? [String],
           parts.contains(pid) {
            for p in parts where p != pid {
                if let other = members[p], other.connected && other.fd >= 0 {
                    writeJson(fd: other.fd, [
                        "type": "BATTLE_SAFE_ABORT",
                        "battleId": bId,
                        "code": code,
                        "message": message
                    ])
                }
            }
            activeBattle = nil
            battleLockstepReady = []
            battleStageLoaded = []
            battleSelections = [:]
            promoteWaitingMembersUnlocked()
        }
    }

    private func processHostHello(fd: Int32, msg: [String: Any]) -> String? {
        guard (msg["protocolVersion"] as? String) == Self.protocolVersion else {
            writeJson(fd: fd, ["type": "REJECT", "code": "VERSION_MISMATCH", "message": "Khác phiên bản giao thức"])
            close(fd)
            return nil
        }

        lock.lock()
        defer { lock.unlock() }

        if let reqPid = msg["playerId"] as? String,
           let reqTok = msg["playerToken"] as? String,
           var existing = members[reqPid], existing.playerToken == reqTok {
            if existing.fd >= 0 && existing.fd != fd { close(existing.fd) }
            existing.fd = fd
            existing.connected = true
            existing.inBackground = false
            members[reqPid] = existing
            let snap = serializeRoomUnlocked()
            writeJson(fd: fd, [
                "type": "WELCOME",
                "reconnected": true,
                "playerId": existing.playerId,
                "playerToken": existing.playerToken,
                "slot": existing.slot ?? NSNull(),
                "role": existing.role,
                "room": snap
            ])
            broadcastUnlocked(["type": "ROOM_SNAPSHOT", "reason": "player_reconnected", "room": snap])
            return existing.playerId
        }

        // Evict disconnected non-host ghost records so force-quit guests can always rejoin cleanly!
        if members.count >= Self.maxPlayers {
            let staleIds = members.values.filter { !$0.connected && $0.role != "host" }.map { $0.playerId }
            for sid in staleIds { members.removeValue(forKey: sid) }
        }
        if members.count >= Self.maxPlayers {
            writeJson(fd: fd, ["type": "REJECT", "code": "ROOM_FULL", "message": "Phòng đã đủ tối đa 3 người chơi."])
            close(fd)
            return nil
        }

        let midBattle = activeBattle != nil
        var assignedSlot: Int? = nil
        if !midBattle {
            let used = Set(members.values.compactMap { ($0.role != "waiting" && $0.connected) ? $0.slot : nil })
            assignedSlot = (0..<Self.maxPlayers).first { !used.contains($0) }
            if assignedSlot == nil {
                writeJson(fd: fd, ["type": "REJECT", "code": "ROOM_FULL", "message": "Phòng đã đủ tối đa 3 người chơi."])
                close(fd)
                return nil
            }
        }

        let pid = (msg["playerId"] as? String) ?? ("P-" + UUID().uuidString.prefix(6).uppercased())
        let tok = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let isFirstHost = members.isEmpty && ((msg["isLocalHost"] as? Bool) == true)
        let role = midBattle ? "waiting" : (isFirstHost ? "host" : "guest")
        let name = String(((msg["name"] as? String) ?? "Trainer").prefix(16))

        let rec = HostMember(
            playerId: pid,
            playerToken: tok,
            name: name,
            slot: assignedSlot,
            role: role,
            connected: true,
            inBackground: false,
            fd: fd,
            overworld: (msg["overworld"] as? [String: Any]) ?? ["zoneId": -1, "placeName": "Loading", "x": 0, "z": 0, "y": 0, "dir": 1, "moving": false, "inBattle": false],
            progression: (msg["progression"] as? [String: Any]) ?? ["badges": 0, "difficulty": "Normal"],
            partySummary: (msg["partySummary"] as? [[String: Any]]) ?? []
        )
        members[pid] = rec
        let snap = serializeRoomUnlocked()
        writeJson(fd: fd, [
            "type": "WELCOME",
            "reconnected": false,
            "playerId": pid,
            "playerToken": tok,
            "slot": assignedSlot ?? NSNull(),
            "role": role,
            "room": snap,
            "queuedUntilBattleEnds": midBattle
        ])
        broadcastUnlocked(["type": "ROOM_SNAPSHOT", "reason": "player_joined", "room": snap])
        return pid
    }

    private func processHostMessage(from pid: String, msg: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        guard var sender = members[pid] else { return }
        let t = (msg["type"] as? String) ?? ""

        switch t {
        case "LEAVE_ROOM":
            let leavingName = sender.name
            abortBattleAndInviteForPlayerUnlocked(
                pid: pid,
                playerName: leavingName,
                code: "PEER_LEFT",
                message: "\(leavingName) đã rời phòng Co-op."
            )
            close(sender.fd)
            members.removeValue(forKey: pid)
            let snap = serializeRoomUnlocked()
            broadcastUnlocked(["type": "ROOM_SNAPSHOT", "reason": "left", "room": snap])

        case "APP_STATE":
            sender.inBackground = (msg["inBackground"] as? Bool) ?? false
            members[pid] = sender
            let snap = serializeRoomUnlocked()
            broadcastUnlocked(["type": "ROOM_SNAPSHOT", "reason": "app_state", "room": snap])

        case "OVERWORLD_STATE":
            guard sender.role != "waiting" else { return }
            if let ow = msg["overworld"] as? [String: Any] { sender.overworld = ow }
            if let pg = msg["progression"] as? [String: Any] { sender.progression = pg }
            if let ps = msg["partySummary"] as? [[String: Any]] { sender.partySummary = ps }
            members[pid] = sender
            broadcastUnlocked([
                "type": "PEER_OVERWORLD",
                "playerId": sender.playerId,
                "slot": sender.slot ?? NSNull(),
                "name": sender.name,
                "overworld": sender.overworld
            ], exclude: pid)

        case "BATTLE_INVITE_REQUEST":
            guard activeBattle == nil, pendingInvite == nil else {
                writeJson(fd: sender.fd, ["type": "BATTLE_INVITE_NONE_ELIGIBLE", "canFallbackSolo": true])
                return
            }
            let senderZone = (sender.overworld["zoneId"] as? Int) ?? -1
            let eligible = members.values.filter {
                $0.playerId != pid && $0.role != "waiting" && $0.connected && !$0.inBackground &&
                (($0.overworld["inBattle"] as? Bool) != true) &&
                (($0.overworld["zoneId"] as? Int) == senderZone)
            }.map { $0.playerId }
            guard !eligible.isEmpty else {
                writeJson(fd: sender.fd, ["type": "BATTLE_INVITE_NONE_ELIGIBLE", "canFallbackSolo": true])
                return
            }
            let invId = "INV-" + UUID().uuidString.prefix(8).uppercased()
            let enc = (msg["encounter"] as? [String: Any]) ?? ["kind": "trainer", "difficulty": "Normal"]
            let diff = (enc["difficulty"] as? String) ?? "Normal"
            pendingInvite = ["inviteId": invId, "initiatorId": pid, "encounter": enc, "difficulty": diff, "eligibleIds": eligible]
            inviteResponses = [pid: "accepted"]
            for tid in eligible {
                if let target = members[tid] {
                    writeJson(fd: target.fd, [
                        "type": "BATTLE_INVITE_INCOMING",
                        "inviteId": invId,
                        "fromPlayerId": pid,
                        "fromName": sender.name,
                        "encounter": enc,
                        "difficulty": diff
                    ])
                }
            }

        case "BATTLE_INVITE_RESPONSE":
            guard let inv = pendingInvite,
                  let invId = inv["inviteId"] as? String,
                  (msg["inviteId"] as? String) == invId,
                  let eligible = inv["eligibleIds"] as? [String],
                  let initId = inv["initiatorId"] as? String else { return }
            inviteResponses[pid] = ((msg["decision"] as? String) == "accept") ? "accepted" : "declined"
            if eligible.allSatisfy({ inviteResponses[$0] != nil }) {
                pendingInvite = nil
                let accepted = [initId] + eligible.filter { inviteResponses[$0] == "accepted" }
                if accepted.count < 2 {
                    if let initM = members[initId] {
                        writeJson(fd: initM.fd, ["type": "BATTLE_INVITE_ALL_DECLINED", "canFallbackSolo": true])
                    }
                    return
                }
                let parts = Array(accepted.prefix(3))
                let mode = parts.count == 3 ? "TRIPLE_3P" : "DOUBLE_2P"
                let maxSlots = parts.count == 3 ? 2 : 3
                let bId = "BTL-" + UUID().uuidString.prefix(8).uppercased()
                let enc = (inv["encounter"] as? [String: Any]) ?? [:]
                let diff = (inv["difficulty"] as? String) ?? "Normal"
                activeBattle = ["battleId": bId, "initiatorId": initId, "phase": "TEAM_SELECT", "mode": mode, "maxSlotsPerPlayer": maxSlots, "participants": parts, "encounter": enc, "difficulty": diff, "turn": 1]
                battleSelections = [:]
                battleStageLoaded = []
                battleLockstepReady = []
                battleTurnCommands = [:]
                capturedWildSlots = []
                saveCommits = []

                for p in parts {
                    if let m = members[p] {
                        writeJson(fd: m.fd, [
                            "type": "BATTLE_PREPARE_TEAM",
                            "battleId": bId,
                            "mode": mode,
                            "maxSlotsPerPlayer": maxSlots,
                            "difficulty": diff,
                            "encounter": enc,
                            "participants": parts.enumerated().map { ["playerId": $0.element, "name": members[$0.element]?.name ?? "", "fieldPosition": $0.offset] }
                        ])
                    }
                }
            }

        case "BATTLE_TEAM_SELECT":
            guard var b = activeBattle,
                  let bId = b["battleId"] as? String,
                  (msg["battleId"] as? String) == bId,
                  let parts = b["participants"] as? [String] else { return }
            let selParty = (msg["selectedParty"] as? [[String: Any]]) ?? []
            let ready = (msg["ready"] as? Bool) ?? false
            if (msg["modifiedAfterReady"] as? Bool) == true {
                for k in battleSelections.keys { battleSelections[k]?["ready"] = false }
            }
            battleSelections[pid] = ["selectedParty": selParty, "ready": ready]
            let statusArr: [[String: Any]] = parts.map { p in
                let s = battleSelections[p]
                let r = (s?["ready"] as? Bool) ?? false
                let arr = (s?["selectedParty"] as? [[String: Any]]) ?? []
                return ["playerId": p, "ready": r, "count": arr.count, "leadSpecies": (arr.first?["speciesName"] as? String) ?? "Pokémon"]
            }
            for p in parts { if let m = members[p] { writeJson(fd: m.fd, ["type": "BATTLE_TEAM_STATUS", "battleId": bId, "teamStatus": statusArr]) } }
            if parts.allSatisfy({ (battleSelections[$0]?["ready"] as? Bool) == true }) {
                b["phase"] = "LOADING_STAGE"
                activeBattle = b
                let mMode = (b["mode"] as? String) ?? "DOUBLE_2P"
                let enc = (b["encounter"] as? [String: Any]) ?? [:]
                let diff = (b["difficulty"] as? String) ?? "Normal"
                let rngSeed = Int.random(in: 1...0x7FFFFFFF)
                var roster: [String: Any] = [:]
                for (idx, pId) in parts.enumerated() {
                    let pParty = (battleSelections[pId]?["selectedParty"] as? [[String: Any]]) ?? []
                    let pGender = (members[pId]?.overworld["gender"] as? Int) ?? 0
                    roster[pId] = [
                        "fieldPosition": idx,
                        "name": members[pId]?.name ?? pId,
                        "gender": pGender,
                        "party": pParty
                    ]
                }
                for p in parts {
                    if let m = members[p] {
                        writeJson(fd: m.fd, [
                            "type": "BATTLE_LOAD_STAGE",
                            "battleId": bId,
                            "initiatorId": (b["initiatorId"] as? String) ?? (parts.first ?? ""),
                            "mode": mMode,
                            "rngSeed": rngSeed,
                            "difficulty": diff,
                            "encounter": enc,
                            "participants": parts.enumerated().map { ["playerId": $0.element, "name": members[$0.element]?.name ?? "", "fieldPosition": $0.offset] },
                            "roster": roster
                        ])
                    }
                }
            }

        case "BATTLE_STAGE_LOADED":
            guard var b = activeBattle,
                  let bId = b["battleId"] as? String,
                  (msg["battleId"] as? String) == bId,
                  let parts = b["participants"] as? [String] else { return }
            battleStageLoaded.insert(pid)
            if parts.allSatisfy({ battleStageLoaded.contains($0) }) {
                b["phase"] = "IN_TURN"
                b["turn"] = 1
                activeBattle = b
                let initId = (b["initiatorId"] as? String) ?? (parts.first ?? "")
                if let initM = members[initId], initM.connected && initM.fd >= 0 {
                    writeJson(fd: initM.fd, ["type": "BATTLE_SNAPSHOT_START", "battleId": bId])
                }
                for p in parts { if let m = members[p] { writeJson(fd: m.fd, ["type": "BATTLE_START_TURN", "battleId": bId, "turn": 1, "capturedWildSlots": Array(capturedWildSlots)]) } }
            }

        case "BATTLE_TURN_COMMAND":
            guard var b = activeBattle,
                  let bId = b["battleId"] as? String,
                  (msg["battleId"] as? String) == bId,
                  let turn = b["turn"] as? Int,
                  (msg["turn"] as? Int) == turn,
                  let parts = b["participants"] as? [String],
                  let cmd = msg["command"] as? [String: Any] else { return }
            var tMap = battleTurnCommands[turn] ?? [:]
            if tMap[pid] != nil { return }
            tMap[pid] = ["playerId": pid, "fieldPosition": parts.firstIndex(of: pid) ?? 0, "command": cmd]
            battleTurnCommands[turn] = tMap

            if parts.allSatisfy({ tMap[$0] != nil }) {
                let ordered = parts.compactMap { tMap[$0] }
                let ballThrowers = ordered.filter { (($0["command"] as? [String: Any])?["action"] as? String) == "BALL" }
                let chosenThrower = ballThrowers.first?["playerId"] as? String
                var captureOutcome: [String: Any]? = nil
                let actionsOut: [[String: Any]] = ordered.map { entry in
                    var out = entry
                    let ePid = (entry["playerId"] as? String) ?? ""
                    let c = (entry["command"] as? [String: Any]) ?? [:]
                    if (c["action"] as? String) == "BALL" {
                        if ePid == chosenThrower {
                            out["ballConsumed"] = true
                            capturedWildSlots.insert((c["targetWildSlot"] as? Int) ?? 0)
                            captureOutcome = ["catcherPlayerId": ePid, "caught": true, "ballConsumed": true, "capturedSpecies": c["targetPokemonSnapshot"] ?? NSNull()]
                        } else {
                            out["ballConsumed"] = false
                            out["cancelledReason"] = "SECOND_BALL_IN_SAME_TURN"
                        }
                    }
                    return out
                }
                let finishWin = ordered.compactMap { ($0["command"] as? [String: Any])?["finishBattleOutcome"] as? String }.first
                if finishWin != nil || captureOutcome != nil {
                    var receipts: [String: Any] = [:]
                    for p in parts {
                        var caughtArr: [Any] = []
                        if (captureOutcome?["catcherPlayerId"] as? String) == p, let snapMon = captureOutcome?["capturedSpecies"] {
                            caughtArr.append(snapMon)
                        }
                        receipts[p] = ["battleId": bId, "playerId": p, "outcome": finishWin ?? "WIN_OR_CAPTURED", "capturedPokemonForSave": caughtArr]
                    }
                    for p in parts { if let m = members[p] { writeJson(fd: m.fd, ["type": "BATTLE_FINAL_RESULT", "battleId": bId, "outcome": finishWin ?? "WIN", "perPlayerReceipts": receipts]) } }
                    activeBattle = nil
                } else {
                    let nextTurn = turn + 1
                    b["turn"] = nextTurn
                    activeBattle = b
                    for p in parts {
                        if let m = members[p] {
                            writeJson(fd: m.fd, ["type": "BATTLE_TURN_RESOLVED", "battleId": bId, "turn": turn, "nextTurn": nextTurn, "turnSeed": Int.random(in: 1...999999), "actions": actionsOut, "captureOutcome": captureOutcome ?? NSNull()])
                        }
                    }
                }
            }

        case "BATTLE_INVITE_CANCEL":
            if let inv = pendingInvite, (inv["initiatorId"] as? String) == pid {
                let eligible = (inv["eligibleIds"] as? [String]) ?? []
                let invId = (inv["inviteId"] as? String) ?? ""
                pendingInvite = nil
                inviteResponses = [:]
                for tid in eligible {
                    if let target = members[tid] {
                        writeJson(fd: target.fd, ["type": "BATTLE_INVITE_EXPIRED", "inviteId": invId])
                    }
                }
            }

        case "BATTLE_SNAPSHOT_BEGIN", "BATTLE_SNAPSHOT_CHUNK", "BATTLE_SNAPSHOT_END", "BATTLE_INPUT_SLICE", "BATTLE_CLIENT_ACTION":
            guard let b = activeBattle,
                  let bId = b["battleId"] as? String,
                  (msg["battleId"] as? String) == bId,
                  let parts = b["participants"] as? [String],
                  parts.contains(pid) else { return }
            var fwd = msg
            fwd["fromPlayerId"] = pid
            for p in parts where p != pid {
                if let m = members[p], m.connected && m.fd >= 0 {
                    writeJson(fd: m.fd, fwd)
                }
            }

        case "BATTLE_LOCKSTEP_READY":
            guard let b = activeBattle,
                  let bId = b["battleId"] as? String,
                  (msg["battleId"] as? String) == bId,
                  let parts = b["participants"] as? [String],
                  parts.contains(pid) else { return }
            battleLockstepReady.insert(pid)
            if parts.allSatisfy({ battleLockstepReady.contains($0) }) {
                for p in parts {
                    if let m = members[p], m.connected && m.fd >= 0 {
                        writeJson(fd: m.fd, [
                            "type": "BATTLE_LOCKSTEP_GO",
                            "battleId": bId,
                            "participants": parts
                        ])
                    }
                }
            }

        case "BATTLE_LOCKSTEP_ABORT":
            guard let b = activeBattle,
                  let bId = b["battleId"] as? String,
                  let parts = b["participants"] as? [String],
                  parts.contains(pid) else { return }
            for p in parts where p != pid {
                if let m = members[p], m.connected && m.fd >= 0 {
                    writeJson(fd: m.fd, [
                        "type": "BATTLE_SAFE_ABORT",
                        "battleId": bId,
                        "code": "PEER_ENDED",
                        "message": "\(sender.name) đã rời khỏi chế độ đồng bộ trận đấu."
                    ])
                }
            }
            activeBattle = nil
            battleLockstepReady = []
            battleStageLoaded = []
            battleSelections = [:]
            promoteWaitingMembersUnlocked()
            let snap = serializeRoomUnlocked()
            broadcastUnlocked(["type": "ROOM_SNAPSHOT", "reason": "battle_aborted", "room": snap])

        case "BATTLE_CLIENT_FINISH":
            // Real 3D DS battle finished natively inside emulator! Commit independent save receipt.
            guard let b = activeBattle,
                  let bId = b["battleId"] as? String,
                  (msg["battleId"] as? String) == bId,
                  let parts = b["participants"] as? [String] else { return }
            let outcome = (msg["outcome"] as? String) ?? "WIN"
            let expGained = (msg["expGained"] as? Int) ?? 0
            var receipts: [String: Any] = [:]
            for p in parts {
                receipts[p] = [
                    "battleId": bId,
                    "playerId": p,
                    "outcome": outcome,
                    "expGained": expGained,
                    "capturedPokemonForSave": (p == pid ? (msg["capturedPokemon"] as? [Any] ?? []) : [])
                ]
            }
            for p in parts {
                if let m = members[p] {
                    writeJson(fd: m.fd, [
                        "type": "BATTLE_FINAL_RESULT",
                        "battleId": bId,
                        "outcome": outcome,
                        "expGained": expGained,
                        "perPlayerReceipts": receipts
                    ])
                }
            }
            activeBattle = nil
            battleLockstepReady = []
            battleStageLoaded = []
            battleSelections = [:]
            promoteWaitingMembersUnlocked()
            let snap = serializeRoomUnlocked()
            broadcastUnlocked(["type": "ROOM_SNAPSHOT", "reason": "battle_finished", "room": snap])

        default:
            break
        }
    }

    private func serializeRoomUnlocked() -> [String: Any] {
        seq += 1
        let memList: [[String: Any]] = members.values.map {
            [
                "playerId": $0.playerId,
                "name": $0.name,
                "slot": $0.slot ?? NSNull(),
                "role": $0.role,
                "connected": $0.connected,
                "inBackground": $0.inBackground,
                "overworld": $0.overworld,
                "progression": $0.progression,
                "partySummary": $0.partySummary
            ]
        }
        return [
            "roomId": roomId,
            "roomName": roomName,
            "epoch": epoch,
            "seq": seq,
            "inBattle": activeBattle != nil,
            "members": memList
        ]
    }

    private func broadcastUnlocked(_ payload: [String: Any], exclude: String? = nil) {
        for (pid, m) in members where pid != exclude && m.connected && m.fd >= 0 {
            writeJson(fd: m.fd, payload)
        }
    }

    // MARK: - Client Connection

    func connectClient(playerName: String, codeOrEndpoint: String, isLocalHost: Bool = false) throws -> [String: Any] {
        if !isLocalHost { leaveAll() }
        let target = try RoomCodeCodec.decodeTarget(codeOrEndpoint)
        self.targetHost = target.host
        self.targetPort = target.port
        self.myPlayerName = playerName

        let fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else { throw NSError(domain: "Coop", code: 500, userInfo: [NSLocalizedDescriptionKey: "socket() failed"]) }
        var one: Int32 = 1
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = target.port.bigEndian
        guard inet_pton(AF_INET, target.host, &addr.sin_addr) == 1 else {
            close(fd)
            throw NSError(domain: "Coop", code: 400, userInfo: [NSLocalizedDescriptionKey: "Địa chỉ IP \(target.host) không hợp lệ"])
        }

        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard rc == 0 else {
            close(fd)
            throw NSError(domain: "Coop", code: 502, userInfo: [NSLocalizedDescriptionKey: "Không kết nối được tới \(target.host):\(target.port)"])
        }

        self.clientFd = fd
        let welcomeSem = DispatchSemaphore(value: 0)
        var welcomeResult: [String: Any]?
        var rejectError: NSError?

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            self.readJsonLines(fd: fd) { msg in
                let t = (msg["type"] as? String) ?? ""
                if t == "WELCOME" {
                    self.clientConnected = true
                    if let pid = msg["playerId"] as? String { self.myPlayerId = pid }
                    if let tok = msg["playerToken"] as? String { self.myPlayerToken = tok }
                    if let rm = msg["room"] as? [String: Any] { self.latestRoomState = rm }
                    if welcomeResult == nil {
                        welcomeResult = msg
                        welcomeSem.signal()
                    }
                    self.onEventForUi?("p2p_event", ["p2pType": "WELCOME", "msg": msg])
                    return
                }
                if t == "REJECT" {
                    let m = (msg["message"] as? String) ?? "Bị từ chối"
                    if welcomeResult == nil && rejectError == nil {
                        rejectError = NSError(domain: "Coop", code: 403, userInfo: [NSLocalizedDescriptionKey: m])
                        welcomeSem.signal()
                    }
                    self.onEventForUi?("p2p_event", ["p2pType": "REJECT", "msg": msg])
                    return
                }
                if t == "ROOM_SNAPSHOT", let rm = msg["room"] as? [String: Any] {
                    self.latestRoomState = rm
                }
                self.onEventForUi?("p2p_event", ["p2pType": t, "msg": msg])
            }
            self.clientConnected = false
            self.onEventForUi?("p2p_event", ["p2pType": "DISCONNECTED", "msg": [:]])
        }

        var hello: [String: Any] = [
            "type": "HELLO",
            "protocolVersion": Self.protocolVersion,
            "romSha256": RomAndSaveUtils.expectedRomSha256,
            "playerId": myPlayerId,
            "name": playerName,
            "isLocalHost": isLocalHost
        ]
        if let tok = myPlayerToken { hello["playerToken"] = tok }
        writeJson(fd: fd, hello)

        _ = welcomeSem.wait(timeout: .now() + 5.0)
        if let err = rejectError { throw err }
        guard let w = welcomeResult else {
            close(fd)
            throw NSError(domain: "Coop", code: 504, userInfo: [NSLocalizedDescriptionKey: "Hết thời gian chờ phản hồi từ phòng"])
        }
        return w
    }

    func clientSend(_ payload: [String: Any]) -> Bool {
        guard clientFd >= 0 else { return false }
        writeJson(fd: clientFd, payload)
        return true
    }

    func leaveAll() {
        let wasHost = hostListenFd >= 0
        if wasHost {
            lock.lock()
            if let inv = pendingInvite, let invId = inv["inviteId"] as? String {
                broadcastUnlocked(["type": "BATTLE_INVITE_EXPIRED", "inviteId": invId])
            }
            if let b = activeBattle, let bId = b["battleId"] as? String {
                broadcastUnlocked([
                    "type": "BATTLE_SAFE_ABORT",
                    "battleId": bId,
                    "code": "HOST_CLOSED",
                    "message": "Chủ phòng đã đóng phòng Co-op — đã khôi phục lại thế giới của bạn."
                ])
            }
            lock.unlock()
        }
        if clientFd >= 0 {
            writeJson(fd: clientFd, ["type": "LEAVE_ROOM"])
            close(clientFd)
            clientFd = -1
        }
        clientConnected = false
        beaconTimer?.cancel()
        beaconTimer = nil
        if udpBeaconFd >= 0 { close(udpBeaconFd); udpBeaconFd = -1 }
        if hostListenFd >= 0 { close(hostListenFd); hostListenFd = -1 }
        lock.lock()
        for (_, m) in members where m.fd >= 0 { close(m.fd) }
        members.removeAll()
        activeBattle = nil
        pendingInvite = nil
        battleLockstepReady = []
        battleStageLoaded = []
        battleSelections = [:]
        lock.unlock()
    }

    // MARK: - Socket Framing Helpers

    private func writeJson(fd: Int32, _ obj: [String: Any]) {
        guard fd >= 0, let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        var line = data
        line.append(0x0A)
        sendLock.lock()
        defer { sendLock.unlock() }
        line.withUnsafeBytes { raw in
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
                    break
                }
            }
        }
    }

    private func readJsonLines(fd: Int32, onLine: ([String: Any]) -> Void) {
        var carry = Data()
        var buf = [UInt8](repeating: 0, count: 16384)
        while true {
            let n = Darwin.recv(fd, &buf, buf.count, 0)
            if n <= 0 { break }
            carry.append(buf, count: n)
            while let nlIdx = carry.firstIndex(of: 0x0A) {
                let slice = carry.subdata(in: 0..<nlIdx)
                carry.removeSubrange(0...nlIdx)
                if !slice.isEmpty,
                   let obj = try? JSONSerialization.jsonObject(with: slice) as? [String: Any] {
                    onLine(obj)
                }
            }
        }
    }
}
