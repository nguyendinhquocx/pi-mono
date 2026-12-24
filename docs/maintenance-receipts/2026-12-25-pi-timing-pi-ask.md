# Maintenance receipt — 2026-12-25 — PI_TIMING đo cặp pi-ask (ask_user remote UI)

Đo theo `docs/perf-extensions.md` Protocol 1+3, sau khi T20 re-approve (`2026-12-25-9eee09baba.md`). Cặp A/B in-pair cùng máy cùng buổi: WITH pi-ask (profile thật) vs WITHOUT (thư mục `extensions/pi-ask` tạm đậu ra ngoài profile, khôi phục ngay sau đo). `PI_TIMING=1 li -p "reply ok"` ×3 mỗi phía, median:

| Chỉ số | WITH pi-ask | WITHOUT pi-ask |
| --- | --- | --- |
| main TOTAL | 3299ms (3006/3299/3574) | 3546ms (4544 cold outlier/3497/3546) |
| ext TOTAL | 1940ms (1780/1940/2232) | 2146ms (2741/2029/2146) |
| resources TOTAL | 143ms | 150ms |

- Chênh ext TOTAL −206ms (có pi-ask nhanh hơn) nằm trong warm drift ±15% mà runbook đã cảnh báo → **không có startup regression đo được** từ pi-ask.
- Import wall-clock in ra ở parallel: 341/392/501ms — theo runbook đây là upper bound bị interleave phình, không dùng làm số thật. Đo thuần bằng `LI_EXT_IMPORT_SEQUENTIAL=1` ×2: import pi-ask **24ms / 17ms**, factory 24/18ms → đạt ngân sách ≤100ms.
- `LI_EXT_SNAPSHOT` trước/sau đậu thư mục: 52 vs 51 extensions, errors 0/0, diff đúng 1 entry `pi-ask/index.ts` — hành vi các extension khác không đổi.
- Giới hạn của phép đo: "before" ở đây là A/B cùng thời điểm của riêng pi-ask, không dựng lại baseline lịch sử trước khi feature tồn tại. Wall-clock ngoài (model reply ~14s/lượt) không dùng làm kết luận.
- Kết luận: gate PI_TIMING trong SPEC-2026-12-23 (owner đã waive lúc đóng sổ, nay đo bổ sung theo yêu cầu owner) — **PASS** ở mức ngân sách import thuần và không regression ext TOTAL.
