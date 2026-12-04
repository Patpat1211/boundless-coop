import Foundation
import Darwin

/// Cross-compatible wire protocol matching `src/net/p2p-room-engine.mjs` 100% bit-for-bit,
/// allowing iPhone <-> iPhone AND iPhone <-> Windows Desktop P2P play over Wi-Fi, Hotspot, VPN, or Port-Forward!
enum RoomCodeCodec {
    private static let crockford = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    static func encode(ip: String, port: UInt16, pinByte: UInt8 = 0x5A) -> String {
        let parts = ip.split(separator: ".").compactMap { UInt8($0) }
        guard parts.count == 4 else { return "\(ip):\(port)" }
        let pHi = UInt8((port >> 8) & 0xFF)
        let pLo = UInt8(port & 0xFF)
        let chk = parts[0] ^ parts[1] ^ parts[2] ^ parts[3] ^ pHi ^ pLo ^ pinByte
        let bytes: [UInt8] = [parts[0], parts[1], parts[2], parts[3], pHi, pLo, chk]

        var bits = 0
        var val = 0
        var out = ""
        for b in bytes {
            val = (val << 8) | Int(b)
            bits += 8
            while bits >= 5 {
                out.append(crockford[(val >> (bits - 5)) & 31])
                bits -= 5
            }
        }
        if bits > 0 {
            out.append(crockford[(val << (5 - bits)) & 31])
        }
        let idx6 = out.index(out.startIndex, offsetBy: min(6, out.count))
        return "\(out[..<idx6])-\(out[idx6...])"
    }

    static func decodeTarget(_ input: String, defaultPort: UInt16 = 7777, pinByte: UInt8 = 0x5A) throws -> (host: String, port: UInt16) {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw NSError(domain: "Coop", code: 400, userInfo: [NSLocalizedDescriptionKey: "Mã phòng trống"]) }

        if trimmed.contains(".") || trimmed.contains(":") {
            let sp = trimmed.split(separator: ":", maxSplits: 1).map(String.init)
            let host = sp[0]
            let p = sp.count > 1 ? (UInt16(sp[1]) ?? 0) : defaultPort
            guard !host.isEmpty, p > 0 else {
                throw NSError(domain: "Coop", code: 400, userInfo: [NSLocalizedDescriptionKey: "Địa chỉ IP:Port không hợp lệ"])
            }
            return (host, p)
        }

        let clean = trimmed.uppercased()
            .replacingOccurrences(of: "-", with: "")
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "I", with: "1")
            .replacingOccurrences(of: "L", with: "1")

        var bits = 0
        var val = 0
        var bytes: [UInt8] = []
        for ch in clean {
            guard let idx = crockford.firstIndex(of: ch) else {
                throw NSError(domain: "Coop", code: 400, userInfo: [NSLocalizedDescriptionKey: "Mã phòng chứa ký tự không hợp lệ"])
            }
            val = (val << 5) | idx
            bits += 5
            if bits >= 8 {
                bytes.append(UInt8((val >> (bits - 8)) & 0xFF))
                bits -= 8
            }
        }
        guard bytes.count >= 7 else {
            throw NSError(domain: "Coop", code: 400, userInfo: [NSLocalizedDescriptionKey: "Mã phòng không đủ độ dài"])
        }
        let chk = bytes[0] ^ bytes[1] ^ bytes[2] ^ bytes[3] ^ bytes[4] ^ bytes[5] ^ pinByte
        guard bytes[6] == chk else {
            throw NSError(domain: "Coop", code: 400, userInfo: [NSLocalizedDescriptionKey: "Sai mã phòng (checksum không khớp)"])
        }
        let host = "\(bytes[0]).\(bytes[1]).\(bytes[2]).\(bytes[3])"
        let port = (UInt16(bytes[4]) << 8) | UInt16(bytes[5])
        return (host, port)
    }

    static func listNetworkEndpoints(port: UInt16) -> [[String: Any]] {
        var out: [[String: Any]] = []
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return out }
        defer { freeifaddrs(ifaddr) }

        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = ptr {
            let flags = Int32(cur.pointee.ifa_flags)
            if (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
               let addr = cur.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) {
                let name = String(cString: cur.pointee.ifa_name)
                if name.hasPrefix("pdp_ip") {
                    ptr = cur.pointee.ifa_next
                    continue
                }
                var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                var maskBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostBuf, socklen_t(hostBuf.count), nil, 0, NI_NUMERICHOST) == 0 {
                    let ip = String(cString: hostBuf)
                    var bcast = "255.255.255.255"
                    if let netmask = cur.pointee.ifa_netmask,
                       getnameinfo(netmask, socklen_t(netmask.pointee.sa_len), &maskBuf, socklen_t(maskBuf.count), nil, 0, NI_NUMERICHOST) == 0 {
                        let maskStr = String(cString: maskBuf)
                        let ipO = ip.split(separator: ".").compactMap { UInt8($0) }
                        let mkO = maskStr.split(separator: ".").compactMap { UInt8($0) }
                        if ipO.count == 4 && mkO.count == 4 {
                            bcast = (0..<4).map { String(ipO[$0] | (~mkO[$0])) }.joined(separator: ".")
                        }
                    }
                    var kind = "LAN / Wi-Fi"
                    if name.hasPrefix("utun") || name.hasPrefix("ppp") || name.hasPrefix("ipsec") {
                        kind = ip.hasPrefix("100.") ? "Tailscale VPN" : "ZeroTier / VPN"
                    } else if name.hasPrefix("bridge") {
                        kind = "Hotspot cá nhân"
                    }
                    out.append([
                        "interface": name,
                        "kind": kind,
                        "ip": ip,
                        "port": Int(port),
                        "endpoint": "\(ip):\(port)",
                        "broadcast": bcast,
                        "roomCode": encode(ip: ip, port: port)
                    ])
                }
            }
            ptr = cur.pointee.ifa_next
        }
        return out
    }
}
