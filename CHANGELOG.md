# Changelog

Các thay đổi đáng chú ý của ClaudeMon, mới nhất ở trên. Dự án chưa đánh số phiên bản nên mỗi mục ghi theo ngày.
Cách cập nhật: xem [README, mục Gỡ, cập nhật](README.md#gỡ-cập-nhật).

## 2026-12-30

### Cần biết khi cập nhật

- `machines.json` cũ vẫn dùng được. Trợ lý tự chạy và tự tóm tắt nhật ký mặc định tắt vì tốn hạn mức; muốn dùng thì chép mục
  `assistant`, `worklog` từ bản mới rồi đặt `enabled: true`.
- Session tự dừng khi cửa sổ 5 giờ chạm 90%. Đổi ngưỡng ở menu Hệ thống.
- Nhánh `claudemon-library` giờ chứa cả việc cần làm, nhật ký và tài liệu: kho của bạn phải để **private**.
- Nên cập nhật mọi máy gần nhau. Agent bản cũ gộp thư viện sẽ bỏ mất nhóm dữ liệu mới cho tới khi agent bản mới đẩy lại.

### Thêm

- **ChatGPT qua Codex**: mở, chat, duyệt quyền session ChatGPT như session Claude.
- **Auto**: tự chọn model và effort cho session mới theo tin đầu.
- **Hạn mức**: thêm thanh 5 giờ / 7 ngày của ChatGPT, tự dừng khi chạm ngưỡng, *Chạy vượt giới hạn* từng session, tự mở cửa
  sổ 5 giờ của ChatGPT, quy token ra giá API trong bảng Context.
- **Trợ lý**: việc cần làm, nhắc việc, bản tin sáng, tự làm việc lúc bạn vắng rồi chờ duyệt, gửi Discord.
- **Nhật ký**: lưới hoạt động cả năm, mỗi ngày đã làm gì, chia Cá nhân / Công ty.
- **Thói quen**: câu hay hỏi lại, chuỗi lệnh và việc tay lặp lại.
- **Tài liệu**: kho báo cáo HTML đồng bộ giữa các máy.
- **Patch note** theo phiên bản trong trang dự án, có tiến độ từng vị trí và hai bản Markdown.
- **Nút nhanh** trên ô nhắn tin, sửa được và gắn được theo dự án.
- **Lệnh terminal** (`!lệnh`) và bảng **MCP server** (`/mcp`).
- Xem CSV / TSV dạng bảng; mở, sửa và góp ý sprite sheet / GIF.
- Tool `crashlytics_*` để Claude đọc issue Crashlytics của dự án.
- Cấu hình `route`, `assistant`, `worklog`, `wakeup.codex` trong `machines.json`.

### Thay đổi

- Session mới có bảng chọn thư mục riêng: ô tìm, Ghim, Gần đây, Thư mục khác.
- Tin viết dở được giữ riêng theo từng session.
- Menu gom theo nhóm, có icon; thẻ hạn mức thu gọn, mỗi tài khoản một hàng.
- Claude Agent SDK lên 0.3.354.

### Giới hạn

- Dùng Cloudflare Tunnel hay proxy khác thì Trợ lý chạy cố định trên máy đầu trong `assistant.machines`, và chỉ đọc lịch sử của
  máy đó. Dùng Tailscale thì không bị.

## 2026-11-06

Bản public đầu tiên.

- Mở, chat, duyệt quyền, dừng và đóng session Claude Code trên mọi PC từ trình duyệt hoặc điện thoại (PWA).
- Sắp xếp session theo thư mục, nhãn, ghim, dự án; task và checklist; đồng bộ qua nhánh git `claudemon-library`.
- Thông báo đẩy khi session xong lượt hoặc cần duyệt.
- Hạn mức Claude và tự mở cửa sổ 5 giờ.
- Ba kiểu giao diện Claude, Retro, Frutiger Aero, mỗi kiểu có sáng và tối.
- Truy cập từ xa qua Tailscale, Cloudflare Tunnel + Access, proxy khác, hoặc chỉ dùng tại chỗ.
