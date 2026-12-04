# Kiểm Kê Dữ Liệu ROM & Bảng Ngoại Lệ — Boundless Black 2 v1.0.8 Co-op

## 1. Xác Minh Tệp ROM Đầu Vào
| Thuộc tính | Giá trị xác minh thực tế |
| :--- | :--- |
| Tên tệp gốc | `Boundless Black 2 v1.0.8.nds` (giữ nguyên bản gốc, mọi chỉnh sửa chạy trên bản sao / patch `.bps`) |
| Kích thước | `536,870,912` bytes (512 MiB, vùng đã dùng gốc `0x1DACC400` ≈ 474.8 MiB) |
| SHA-256 gốc | `dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711` (**khớp 100%**) |
| Game Title / Game Code | `POKEMON B2` / `TWL-IMWE-USA` (`IMWE`, nền `White2Upgrade` / `PMC`) |
| ARM9 Binary | ROM offset `0x1D0DA000`, RAM `0x02004000`, Entry `0x02004800`, Size `589,988` bytes |
| ARM9 Overlays | `344` overlays (`id 0..343`, Battle Engine tại Overlay `36` RAM `0x0217F600`) |
| Patch Co-op sinh tự động | `patches/boundless-black-2-v1.0.8-coop.bps` (`81,818` bytes, kiểm tra CRC32 + SHA-256 hai chiều) |
| SHA-256 sau áp patch Co-op | `986abe0d5da9736abdbd9f22af66595563089c2146c4f1518aab81562b1cbfbc` |

---

## 2. Thống Kê Nội Dung Unova & Johto (Trích Xuất Từ NitroFS / NARC)
- **Pokémon & Form (`a/0/0/2 #90`, `a/0/1/6`)**: `1,086` mục tên loài, `1,547` bản ghi Personal (bao gồm đầy đủ Gen 1–9, Regional Forms, Mega Evolution, Primal Reversion và dạng Gigantamax chuyển thành Mega).
- **Chiêu thức & Vật phẩm (`a/0/0/2 #403`, `#64`)**: `920` chiêu thức, `1,179` vật phẩm (có Mega Stones, Red/Blue Orb, Nature Mints, Ability Patch).
- **Bản đồ / Zone (`a/0/1/2` + `a/0/0/2 #109`)**: Tổng cộng **`1,268` zones**:
  - **Unova & khu vực liên kết**: `1,021` zones (`143` zones có bảng gặp Pokémon hoang dã).
  - **Johto (vùng thứ hai đầy đủ)**: `247` zones (`76` zones có bảng gặp Pokémon hoang dã — New Bark, Cherrygrove, Violet, Azalea, Goldenrod, Ecruteak, Olivine, Cianwood, Mahogany, Blackthorn, Indigo Plateau, Mt. Silver, Whirl Islands, Sinjoh Ruins...).
- **Wild Encounters (`a/1/2/7`)**: `219` bảng tỉ lệ xuất hiện hoang dã khớp 1-1 với `219` zone hoang dã.
- **Trainers (`a/0/9/1` `trdata` & `a/0/9/2` `trpoke`)**: Tổng cộng **`1,271` Trainers**:
  - Trước patch Co-op: `1,207` Single, `36` Double, `15` Triple, `13` Rotation.
  - Sau patch `boundless-black-2-v1.0.8-coop.bps`:
    - Nâng **Leader Cheren** (`#156` Normal/Easy & `#764` Challenge) từ 4 lên **6 Pokémon hệ Normal** (`Patrat`, `Buneary`, `Wooloo`, `Aipom`, `Stufful [Normal/Fighting]`, `Lillipup`) ở thể thức Double + AI phối hợp (`aiFlags |= 0x87`).
    - Nâng **Leader Roxie** (`#157` Normal/Easy & `#765` Challenge) từ 5 lên **6 Pokémon mang hệ Poison hợp lệ** (`Glimmet [Rock/Poison]`, `Koffing [Poison]`, `Toxel [Electric/Poison]`, `Hisuian Sneasel form=1 [Fighting/Poison]`, `Salandit [Poison/Fire]`, `Whirlipede [Bug/Poison]`).
    - Các Gym Leader còn lại ở Unova (Burgh, Elesa, Clay, Skyla, Drayden, Marlon), Johto (Falkner, Bugsy, Whitney, Morty, Chuck, Jasmine, Pryce, Clair), Elite Four (Shauntal, Marshal, Grimsley, Caitlin; Will, Koga, Bruno, Karen) và Champion (Iris, Lance, Red) **đã có sẵn đội hình 6 Pokémon** trong Boundless v1.0.8 và được chuyển sang **Double Battle + AI Synergy (`0x87`)**.
    - Chuyển **`965` Trainer đường đi / Gym / Story** (có từ 2 Pokémon trở lên và `maxLevel >= 11`) sang Double Battle, giữ nguyên các trận đầu game khi người chơi mới chỉ có 1 Pokémon khởi đầu.
- **Options & Độ khó (`a/0/0/2 #32`, `#67`)**:
  - Menu `OPTIONS` gốc: `TEXT SPEED`, `BATTLE SCENE`, `BATTLE STYLE (SHIFT/SET)`, `SOUND`, `SAVE BEFORE IR`.
  - Độ khó (`EASY MODE` / `NORMAL MODE` / `CHALLENGE MODE`): được script của Mom mở khóa ngay đầu game tại nhà ở Aspertia City (`Zone 428`) và chốt nhất quán khi lập trận Co-op.

---

## 3. Bảng Kiểm Kê Ngoại Lệ Có Bằng Chứng Nhị Phân (Script `a/0/5/6`)

Các sự kiện dưới đây gọi opcode `0x0086` (`MultiTrainerBattle` có NPC đồng minh cố định theo kịch bản) hoặc là trận hướng dẫn 1v1 lúc mới nhận Starter. Patch `.bps` và bộ điều phối Co-op **giữ nguyên script gốc** cho các ID này để không làm gãy cờ cốt truyện:

| STT | Vùng | Khu vực (`Zone ID`) | `Script ID` & Offset | Đồng minh kịch bản (`Ally ID`) | Đối thủ kịch bản (`Foe 1` & `Foe 2`) | Lý do giữ ngoại lệ |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | Unova | Aspertia Lookout (`427`) | `scr 742` (Starter Tutorial) | Không (1v1 bắt buộc) | Rival Hugh (`Lv5` 1 Pokémon) | Người chơi vừa nhận đúng 1 Starter, chưa đủ điều kiện 2v2 |
| 2 | Unova | Striaton City (`7`) | `script 14 @ 0x0774` | `#495` Cilan (3 mon) | `#496` Zinzolin & `#494` Cress | Tag battle cốt truyện với Cilan |
| 3 | Unova | Nimbasa City (`62`) | `script 124 @ 0x0B7E, 0x0BE4` | `#360/#361` Nate/Rosa (3 mon) | `#732` Emmet & `#733` Ingo/Subway | Sự kiện Multi Battle Battle Subway tại Nimbasa |
| 4 | Unova | Castelia Sewers (`495`) | `script 990 @ 0x0494` | `#588` Rival Hugh (3 mon) | `#342` & `#356` Team Plasma Grunts | Hugh đi kèm làm đồng minh bắt buộc trong cống ngầm |
| 5 | Unova | Lacunosa Town (`406`) | `script 812 @ 0x0BE6` | `#701` Rival Hugh (3 mon) | `#705` / `#704` Zinzolin & Grunt | Sự kiện cốt truyện Team Plasma tại Lacunosa |
| 6 | Unova | Plasma Frigate (`552`) | `script 1104 @ 0x07DE, 0x07EE` | `#369` Hugh / `#370` Cheren | `#376` & `#377` Team Plasma Grunts | Cốt truyện đột nhập tàu Plasma Frigate |
| 7 | Unova | Plasma Frigate (`553`) | `script 1106 @ 0x0162` | `#794` Rival Hugh (3 mon) | `#798` & `#799` Team Plasma Grunts | Trận nối tiếp có Hugh đi cùng trên boong tàu |
| 8 | Unova | Plasma Frigate (`556`) | `script 1112 @ 0x0228` | `#795` Rival Hugh (3 mon) | `#797` Grunt & `#347` Shadow Triad | Trận cốt truyện gặp Shadow Triad |
| 9 | Unova | Plasma Frigate (`563`) | `script 1126 @ 0x0110` | `#795` Rival Hugh (3 mon) | `#798` & `#799` Team Plasma Grunts | Phòng giam Kyurem trên Plasma Frigate |
| 10 | Johto | Ecruteak City (`1100`) | `script 1483 @ 0x0A70` | `#1251` Story Ally (2 mon) | `#1247` & `#1248` Boss Grunts | Sự kiện cốt truyện vùng Johto tại Ecruteak |
| 11 | Johto | Ilex Forest (`1120`) | `script 1523 @ 0x117E` | `#1113` Story Ally (2 mon) | `#1114` & `#1115` Boss Grunts | Sự kiện cốt truyện rừng Ilex vùng Johto |
