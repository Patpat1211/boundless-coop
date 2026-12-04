import Foundation
import CryptoKit

/// Pure Swift BPS1 Patcher & Save (.sav <-> .dsv) Converter for iPhone standalone execution.
/// Never modifies the user's original ROM in Documents/ — writes patched copy to Library/Caches/.
enum RomAndSaveUtils {
    static let expectedRomSha256 = "dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711"
    static let dsvCookie = "|-DESMUME SAVE-|"
    static let dsvSnipPrefix = "|<--Snip above here to create a raw sav by excluding this DeSmuME savedata footer:"
    static let dsvFooterLen = 122

    private static let crc32Table: [UInt32] = {
        (0..<256).map { i -> UInt32 in
            var c = UInt32(i)
            for _ in 0..<8 {
                c = (c & 1) != 0 ? (0xEDB88320 ^ (c >> 1)) : (c >> 1)
            }
            return c
        }
    }()

    static func crc32(_ data: Data) -> UInt32 {
        var c: UInt32 = 0xFFFFFFFF
        data.withUnsafeBytes { rawBuf in
            guard let ptr = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
            for i in 0..<rawBuf.count {
                let idx = Int((c ^ UInt32(ptr[i])) & 0xFF)
                c = crc32Table[idx] ^ (c >> 8)
            }
        }
        return c ^ 0xFFFFFFFF
    }

    static func sha256Hex(of url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while autoreleasepool(invoking: {
            let chunk = handle.readData(ofLength: 8 * 1024 * 1024)
            if chunk.isEmpty { return false }
            hasher.update(data: chunk)
            return true
        }) {}
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func sha256Hex(data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func decodeVarInt(_ bytes: UnsafePointer<UInt8>, count: Int, pos: inout Int) throws -> Int {
        var data: UInt64 = 0
        var shift: UInt64 = 1
        while true {
            guard pos < count else { throw NSError(domain: "BPS", code: 1, userInfo: [NSLocalizedDescriptionKey: "Truncated BPS varint"]) }
            let x = UInt64(bytes[pos])
            pos += 1
            data += (x & 0x7F) * shift
            if (x & 0x80) != 0 { break }
            shift <<= 7
            data += shift
        }
        return Int(data)
    }

    /// Apply BPS1 patch from `patchURL` onto `sourceURL`, writing patched copy to `destURL` safely on disk.
    static func applyBpsPatchIfNeeded(sourceURL: URL, patchURL: URL, destURL: URL) throws -> URL {
        if FileManager.default.fileExists(atPath: destURL.path) {
            let attr = try? FileManager.default.attributesOfItem(atPath: destURL.path)
            if let sz = attr?[.size] as? UInt64, sz >= 500_000_000 {
                return destURL
            }
        }

        let srcSha = try sha256Hex(of: sourceURL)
        guard srcSha == expectedRomSha256 else {
            // If user already supplied a pre-patched ROM, use it directly without mutating
            return sourceURL
        }

        let sourceData = try Data(contentsOf: sourceURL, options: .mappedIfSafe)
        let patchData = try Data(contentsOf: patchURL)
        guard patchData.count >= 19,
              String(data: patchData.subdata(in: 0..<4), encoding: .ascii) == "BPS1" else {
            return sourceURL
        }

        let tmpURL = destURL.appendingPathExtension("tmp")
        try? FileManager.default.removeItem(at: tmpURL)
        // APFS clonefile on iOS: zero extra disk blocks and < 1 MB RAM instead of 536 MB heap!
        try FileManager.default.copyItem(at: sourceURL, to: tmpURL)
        let outHandle = try FileHandle(forUpdating: tmpURL)
        defer { try? outHandle.close() }

        try sourceData.withUnsafeBytes { srcRaw in
            try patchData.withUnsafeBytes { patRaw in
                let srcPtr = srcRaw.bindMemory(to: UInt8.self).baseAddress!
                let patPtr = patRaw.bindMemory(to: UInt8.self).baseAddress!
                let patCount = patRaw.count

                var pos = 4
                let sourceSize = try decodeVarInt(patPtr, count: patCount, pos: &pos)
                let targetSize = try decodeVarInt(patPtr, count: patCount, pos: &pos)
                guard sourceSize == srcRaw.count else {
                    throw NSError(domain: "BPS", code: 2, userInfo: [NSLocalizedDescriptionKey: "ROM size mismatch"])
                }
                if targetSize != sourceSize {
                    try outHandle.truncate(atOffset: UInt64(targetSize))
                }
                let metaLen = try decodeVarInt(patPtr, count: patCount, pos: &pos)
                pos += metaLen

                var outOff = 0
                var srcRel = 0
                var dstRel = 0
                let endActions = patCount - 12

                while pos < endActions {
                    guard let cmdData = try? decodeVarInt(patPtr, count: patCount, pos: &pos) else { break }
                    let cmd = cmdData & 3
                    let len = (cmdData >> 2) + 1
                    if cmd == 0 {
                        // Identical to cloned sourceURL at outOff
                        outOff += len
                    } else if cmd == 1 {
                        try outHandle.seek(toOffset: UInt64(outOff))
                        outHandle.write(Data(bytes: patPtr + pos, count: len))
                        pos += len
                        outOff += len
                    } else if cmd == 2 {
                        let d = (try? decodeVarInt(patPtr, count: patCount, pos: &pos)) ?? 0
                        srcRel += ((d & 1) != 0 ? -1 : 1) * (d >> 1)
                        try outHandle.seek(toOffset: UInt64(outOff))
                        outHandle.write(Data(bytes: srcPtr + srcRel, count: len))
                        srcRel += len
                        outOff += len
                    } else {
                        let d = (try? decodeVarInt(patPtr, count: patCount, pos: &pos)) ?? 0
                        dstRel += ((d & 1) != 0 ? -1 : 1) * (d >> 1)
                        for _ in 0..<len {
                            try outHandle.seek(toOffset: UInt64(dstRel))
                            let b = outHandle.readData(ofLength: 1)
                            try outHandle.seek(toOffset: UInt64(outOff))
                            outHandle.write(b)
                            outOff += 1
                            dstRel += 1
                        }
                    }
                }
            }
        }
        try outHandle.synchronize()
        try? outHandle.close()
        try? FileManager.default.removeItem(at: destURL)
        try FileManager.default.moveItem(at: tmpURL, to: destURL)
        return destURL
    }

    static func dsvToSav(_ data: Data) -> Data {
        if data.count >= dsvFooterLen,
           let tail = String(data: data.subdata(in: (data.count - 16)..<data.count), encoding: .ascii),
           tail == dsvCookie {
            return data.subdata(in: 0..<(data.count - dsvFooterLen))
        }
        return data
    }

    static func savToDsv(_ data: Data, targetRawSize: Int = 1_048_576) -> Data {
        let raw = dsvToSav(data)
        var normalized = Data(repeating: 0xFF, count: targetRawSize)
        let copyLen = min(raw.count, targetRawSize)
        normalized.replaceSubrange(0..<copyLen, with: raw.subdata(in: 0..<copyLen))

        var footer = Data(repeating: 0, count: dsvFooterLen)
        if let prefixBytes = dsvSnipPrefix.data(using: .ascii) {
            footer.replaceSubrange(0..<prefixBytes.count, with: prefixBytes)
        }
        func putU32(_ val: UInt32, at off: Int) {
            var le = val.littleEndian
            withUnsafeBytes(of: &le) { footer.replaceSubrange(off..<(off + 4), with: $0) }
        }
        let rawU32 = UInt32(targetRawSize)
        putU32(rawU32, at: 82)
        putU32(rawU32, at: 86)
        putU32(targetRawSize <= 524_288 ? 6 : 7, at: 90)
        putU32(3, at: 94)
        putU32(rawU32, at: 98)
        putU32(0, at: 102)
        if let cookieBytes = dsvCookie.data(using: .ascii) {
            footer.replaceSubrange(106..<(106 + cookieBytes.count), with: cookieBytes)
        }
        normalized.append(footer)
        return normalized
    }
}
