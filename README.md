# Boundless Black 2 v1.0.8 — Bản Mod & App Co-op P2P (Wi-Fi / LAN / VPN / Mở Port)

Dự án triển khai chế độ **Co-op trực tiếp (2–3 người chơi)** cho bản ROM **Pokémon Boundless Black 2 v1.0.8** (`SHA-256: dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711`), giữ nguyên 100% engine gốc, nội dung hai vùng **Unova + Johto** (`1,268` zones, `1,025+` Pokémon Gen 1–9, Mega Evolution, Primal Reversion), save độc lập từng máy (`.dsv` / `.sav` tương thích **Delta** trên iPhone) và kết nối **P2P trực tiếp không qua web dịch vụ**.

---

## 1. Kiến Trúc Kết Nối (Cùng Wi-Fi / VPN / Mở Port)

Thay vì phụ thuộc vào trang web đám mây, chính thiết bị của người tạo phòng đóng vai trò **Host TCP/UDP trực tiếp**:
- **Cùng Wi-Fi / Điểm truy cập cá nhân (Hotspot) / Mạng LAN**:
  - Máy 1 bấm **Tạo Phòng** → mở cổng TCP (mặc định `7777`) và phát gói quảng bá **UDP cổng `7778` + Bonjour `_boundlesscoop._tcp`**.
  - Máy 2 & Máy 3 mở app sẽ thấy ngay phòng trong danh sách **"Phòng tìm thấy trên cùng Wi-Fi / LAN / VPN"** → bấm **Vào ngay** không cần gõ IP.
- **Khác mạng qua VPN (Radmin VPN, ZeroTier, Tailscale, WireGuard)**:
  - Bật cùng mạng ảo VPN trên các điện thoại/máy tính (ví dụ Tailscale / ZeroTier trên iOS hoặc Radmin VPN / ZeroTier trên PC).
  - App tự nhận diện card mạng ảo (`26.x.x.x`, `100.x.x.x`, `10.x.x.x`, `utun*` trên iOS) và hiển thị sẵn **Mã Phòng (`XXXXXX-XXXXXX`)** kèm **`IP:Port`** để gửi cho bạn bè kết nối thẳng.
- **Khác mạng qua Mở Port (Port Forwarding trên Router)**:
  - Tùy chỉnh cổng TCP ngay trên giao diện Tạo Phòng (mặc định `7777`), NAT/Port-Forward cổng TCP đó trên router về IP LAN của máy chủ phòng, rồi gửi `IP_WAN:Port` (hoặc tên miền DDNS) cho bạn bè nhập vào ô **Kết nối**.

---

## 2. Cấu Trúc Thư Mục Chính

- `src/net/p2p-room-engine.mjs`: Giao thức TCP/UDP P2P Host & Client, mã hóa Mã Phòng Base32 có checksum, tự động phát hiện LAN/VPN, giới hạn 3 người, hàng đợi `waiting` khi vào giữa trận, tự kết nối lại khi app xuống nền và chuyển quyền Chủ phòng (`HOST_MIGRATED`).
- `src/coop/bw2-ram-bridge.mjs` & `src/coop/bw2-pokemon-codec.mjs`: Đọc/ghi trực tiếp bộ nhớ NDS `MMU.MAIN_MEM` (`[0x02092290]` & `0x0220F310`) để lấy tọa độ thực `(zoneId, worldX, worldZ, y, dir)`, giải mã `PartyPokemon` 220-byte từ save riêng và thêm Pokémon hoang dã bắt được vào đúng save của người bắt.
- `src/save/save-converter.mjs` & `src/save/atomic-battle-ledger.mjs`: Chuyển đổi chuẩn 2 chiều `.sav` ↔ `.dsv` (khớp 122-byte footer của DeSmuME & **Delta iOS**), kèm nhật ký ghi kết quả trận đấu 2 pha (`RESULT_RECEIVED` → `COMMITTED_VERIFIED`) chống áp trùng gói hoặc mất dữ liệu khi tắt app đột ngột.
- `src/rom/bps-patcher.mjs` & `tools/build-coop-rom-patch.mjs`: Bộ tạo & áp patch chuẩn `BPS1` kiểm tra CRC32 + SHA-256 nghiêm ngặt; nâng đội hình Gym Leader đầu game (Cheren, Roxie) lên đủ **6 Pokémon đúng hệ Gym** và chuyển `965` Trainer đủ tiến độ sang **Double Battle + AI Synergy**, giữ nguyên 12 sự kiện Multi-Battle có đồng minh cốt truyện (xem `docs/ROM_INVENTORY_AND_EXCEPTIONS.md`).
- `app/`: Ứng dụng chạy độc lập kèm giao diện điều khiển cảm ứng iPhone / bàn phím, đồng bộ sprite Trainer (Nate, Rosa, Hugh) ngoài map không cản đường/không đè NPC, chọn đội hình Co-op 2P Double (3+3) / 3P Triple (2+2+2) và **WebGL2 Shader 2D (`Crisp 2D` / `Glow nhẹ` / `Tắt`)**.
- `ios-app/` & `.github/workflows/build-ios-ipa.yml`: Mã nguồn ứng dụng iOS Native (`Swift` + `Network.framework` TCP/Bonjour + `WKWebView` chạy core ARM-to-WASM JIT 60 FPS không cần AltJIT) đóng gói ra `BoundlessCoop-iOS-AltServer.ipa` để cài qua **AltServer / SideStore**.

---

## 3. Lệnh Chạy & Kiểm Thử Trên Máy Hiện Tại

> **Lưu ý bản quyền**: Kho mã nguồn và bản đóng gói **không đính kèm ROM hay save cá nhân**. Tệp `Boundless Black 2 v1.0.8.nds` gốc được giữ nguyên vẹn không sửa đổi; bản sao đã áp patch nằm trong `artifacts/` và `patches/boundless-black-2-v1.0.8-coop.bps`.

```powershell
# 1. Kiểm tra header, NitroFS & kiểm kê toàn bộ Unova + Johto từ ROM gốc
npm run inspect:rom
npm run inventory:rom

# 2. Sinh và xác minh patch BPS Co-op (kiểm tra SHA-256 hai chiều)
npm run build:patch

# 3. Mở 2 hoặc 3 cửa sổ App độc lập để chơi/thử nghiệm trên cùng máy hoặc qua LAN/VPN
npm run launch:p1   # Cửa sổ Người chơi 1 (UI 127.0.0.1:4101, P2P TCP 7777)
npm run launch:p2   # Cửa sổ Người chơi 2 (UI 127.0.0.1:4102, P2P TCP 7778)
npm run launch:p3   # Cửa sổ Người chơi 3 (UI 127.0.0.1:4103, P2P TCP 7779)

# 4. Chạy bộ kiểm thử tự động (Boot, Save/Reload .sav/.dsv, P2P Room, Overworld Sprite, 2v2/3v3 & Wild Catch)
node tests/verify-save-reload.mjs
npm run test:coop
```

---

## 4. Cài Đặt Lên Hai iPhone Qua AltServer / SideStore

1. Đẩy thư mục dự án lên GitHub cá nhân (không đẩy file `.nds` — đã loại trừ trong `.gitignore`) và bấm chạy Action **`Build Boundless Co-op iOS IPA (AltServer / SideStore)`** (`.github/workflows/build-ios-ipa.yml`) để nhận file `BoundlessCoop-iOS-AltServer.ipa` (hoặc mở `ios-app/` bằng `xcodegen` + Xcode trên macOS).
2. Cắm iPhone vào máy tính đang chạy **`AltServer.exe`** (`C:\Program Files (x86)\AltServer\AltServer.exe`), giữ phím `Shift` click biểu tượng AltServer ở khay hệ thống → chọn **Sideload .ipa** → chọn `BoundlessCoop-iOS-AltServer.ipa` và đăng nhập Apple ID để ký và cài lên cả hai iPhone.
3. Trên mỗi iPhone, mở ứng dụng **Tệp (Files)** → `Trên iPhone của tôi (On My iPhone)` → `Boundless Co-op` để chép file `Boundless Black 2 v1.0.8.nds` riêng của bạn vào (hoặc bấm **Chọn file .nds** ngay trong app).
4. Cho phép quyền **Mạng cục bộ (Local Network)** khi iOS hỏi lần đầu.
   - **Chơi cùng Wi-Fi / Hotspot**: Máy 1 bấm **Tạo Phòng**, Máy 2 bấm **Vào ngay** trong mục phòng LAN tự tìm thấy.
   - **Chơi từ xa 2 mạng khác nhau**: Bật **Tailscale** hoặc **ZeroTier** trên cả 2 iPhone (cùng 1 network ID), Máy 1 bấm **Tạo Phòng** rồi gửi Mã Phòng / `IP:7777` hiển thị ở dòng `Tailscale / ZeroTier VPN` cho Máy 2 kết nối.

---

## 5. Sao Lưu & Chuyển Đổi Save Giữa Delta Và Boundless Co-op

- Trong khung **1. ROM & Save Độc Lập**, bấm **Xuất .dsv** (dùng trực tiếp cho DeSmuME / Delta iOS) hoặc **Xuất .sav** (512 KB/1 MB raw Flash chuẩn cho melonDS / PKHeX).
- Để mang save đang chơi dở trên **Delta** sang Co-op: trong Delta nhấn giữ biểu tượng game → *Manage Save File* → *Export Save File* (`.dsv` hoặc `.sav`) → vào Boundless Co-op bấm **Nhập .dsv / .sav (Delta)**.
