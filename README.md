# Li

Fork cá nhân của [Pi](https://pi.dev) (pi-mono của Earendil Works), được tùy biến sâu cho workflow hằng ngày của owner: điều phối nhiều agent, MCP chạy on-demand, và quy trình build/promote có gate đo lường.

> Đây là fork cá nhân để dùng nội bộ, không phải bản phân phối chính thức của Pi. Code gốc thuộc upstream Pi (MIT, xem `LICENSE`); các thay đổi riêng của Li nằm trên branch `li/stable` và được ghi lại trong `docs/li-maintenance.md` cùng các spec đã archive ở `docs/specs/`.

## Điểm khác biệt chính so với upstream

- **MCP lazy-connect + idle-disconnect** — server MCP không còn spawn sẵn lúc mở session: nối khi cần dùng (đúng một server cho named call, nối tập ứng viên cho discovery/tên động), tự đóng transport sau 300 giây idle với metadata được giữ nguyên, reconnect + re-discover trước mỗi lần gọi sau idle. Server dạng direct vẫn eager như upstream. Xem spec đã archive `SPEC-2026-12-13` và `packages/coding-agent/docs/mcp.md`.
- **Subagent-tab execution lanes** — spawn child Pi trong cửa sổ riêng, execution parent (EP) cho task có ownership/acceptance rõ, generic child read-only cho review/scout.
- **Peer sessions & coordination** — các session Pi/Li trên máy phối hợp qua mailbox có consent, execution run có manifest/budget/writer lease, cross-host relay qua ProDesk.
- **Codemode + tool search** — gọi tool qua sandbox script và tìm kiếm tool lười, giảm token prompt cho tập tool rất lớn.
- **Handoff & session continuity** — chuyển ngữ cảnh giữa các session/agent bằng continuation file và checkpoint có kiểm chứng.
- **Build/promote có gate** — bundle Li được build fail-closed với receipt (2-phase), snapshot profile trước lần boot đầu, re-approve T20 theo artifact hash; xem `docs/li-maintenance.md` (bắt buộc đọc trước khi build/promote).

## Bắt đầu

```bash
git clone https://github.com/nguyendinhquocx/pi-mono.git
cd pi-mono
git checkout li/stable
npm ci --ignore-scripts
node scripts/build-li.mjs --offline
npm run check
```

Sau build, chạy bằng wrapper của repo:

```bash
./bin/li.cmd --version   # Windows
./bin/li --version       # POSIX
```

Lưu ý vận hành quan trọng:

- Pi và Li dùng chung profile `~/.pi` (auth, settings, extensions, sessions). Không mở cùng một session file bằng cả Pi và Li cùng lúc.
- `li update` (mọi biến thể) bị chặn trong code — nâng cấp bằng quy trình candidate → build gate → promote trong `docs/li-maintenance.md`, không tự update tại chỗ.
- Đồng bộ upstream là **chọn lọc** (cherry-pick/merge có xét duyệt từng đợt theo quy trình trong runbook), không merge full tự động.

## Cấu trúc repo

Monorepo giữ nguyên cấu trúc của upstream Pi (`packages/ai`, `packages/agent`, `packages/tui`, `packages/coding-agent`, ...). Phần riêng của Li tập trung ở:

- `packages/coding-agent/src/extensions/mcp/` — MCP client lifecycle (policy thuần, lazy connect, idle eviction)
- `packages/coding-agent/src/core/` — các điểm neo hẹp cho restore tool sau cutoff, session-open gate (T20)
- `docs/li-maintenance.md` — runbook build/promote/rollback (nguồn sự thật vận hành)
- `docs/specs/` — spec đã archive kèm receipt; mục đang triển khai nằm ở `docs/specs/.working/`

## Development

Trước mọi thay đổi đụng runtime/build/promote, đọc `docs/li-maintenance.md`. Mọi thay đổi vào đường nóng (startup, mỗi turn, timer nền) phải kèm số đo trước/sau trong receipt — đây là nguyên tắc hệ thống của Li, ghi trong spec `SPEC-2026-12-13`. Build xong phải re-approve T20 theo artifact hash mới trước khi session mới dùng bundle (thiếu bước này `/trim` sẽ refuse `promotion_required`).

## License

MIT — xem `LICENSE`. Copyright thuộc các tác giả upstream Pi (Mario Zechner / Earendil Works); phần tùy biến của fork nằm trên branch `li/stable` theo cùng license.
