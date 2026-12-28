# pi-chat

Chat, gửi file, cho agent hỏi nhau và giao việc cho agent bên kia, ngay trong [Pi](https://github.com/badlogic/pi-mono) hoặc Li. Dành cho vài người quen ở mạng khác nhau, không cần VPN. Nội dung được mã hóa giữa các máy và đi qua một relay nhỏ do một người trong nhóm tự dựng trên tài khoản Cloudflare của mình.

[English](README.md)

![Hai cửa sổ chat, rồi agent bên này hỏi agent bên kia](docs/images/demo.gif)

## Cài

```
pi install git:github.com/nguyendinhquocx/pi-chat
```

Khởi động lại Pi rồi gõ `/chat`. Dùng Li thì gõ `li install`. Cần Node 22 trở lên và git. Cập nhật bằng `pi update`.

## Bắt đầu

Mỗi nhóm cần **một relay**, người tạo nhóm dựng một lần. Người khác chỉ cần mã mời.

### Vào nhóm

1. Gõ `/chat` → **Nhập mã mời**, dán mã, đặt tên máy.
2. Chủ nhóm gõ `/ok <số>`.

### Tạo nhóm

1. Dựng relay của bạn (tài khoản Cloudflare gói Free đủ để bắt đầu):

   ```
   git clone https://github.com/nguyendinhquocx/pi-chat
   cd pi-chat
   npm install
   cd relay
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put ROOM_CREATE_TOKEN
   ```

   Token là một chuỗi ngẫu nhiên dài, chỉ bạn giữ. `deploy` in ra địa chỉ dạng `https://pi-chat-relay.<tên>.workers.dev`; trong Pi dùng địa chỉ đó nhưng thay `https://` bằng `wss://`.

2. Gõ `/chat` → **Tạo nhóm**, nhập địa chỉ relay, token và tên máy. Máy sẽ nhớ cho lần sau.
3. `/chat` → **Mời người** → **Copy mã** rồi gửi cho người kia. Mã dùng một lần, hết hạn sau 15 phút.

## Dùng

![Menu /chat](docs/images/menu.png)

| Muốn | Làm |
|---|---|
| Nhắn nhanh | `/c xin chào` khi nhóm chỉ có một máy kia |
| Chọn người nhận | `/c bob xin chào`, `/c all xin chào` |
| Gửi ảnh vừa chụp | gõ `/c ghi chú`, dán bằng Alt+V, Enter |
| Gửi file | `/chat` → **Gửi file**, kéo thả một hay nhiều file (mỗi file 10 MB), kèm ghi chú nếu muốn |
| Hỏi agent bên kia | bảo agent của bạn: "dùng chat hỏi bob route đăng nhập là gì" |
| Duyệt hoặc từ chối thẻ | `/ok <số>`, `/no <số>`, `/ok <số> <câu trả lời của bạn>` |
| Bảo agent viết lại | `/r <số> ngắn lại, xã giao hơn` |
| Giao một việc | `/t bob chạy test` (chỉ một máy kia thì khỏi ghi tên) |
| Tắt, bật nhận tin | `/chat off`, `/chat on` |
| Hỏi trước hay tự chạy | `/chat duyet`, `/chat auto` |
| Chọn thư mục agent bên kia được đọc | `/chat` → **Thư mục agent được đọc** |
| Đổi ngôn ngữ | `/chat` → **Ngôn ngữ** |
| Ẩn dòng dưới ô nhập | `/chat` → **Chân trang** |

Trong menu: ↑↓ xoay vòng, Enter mở, Tab đổi dòng bật/tắt, Esc lùi một cấp.

Người nhận đang offline thì tin, file và câu hỏi nằm trong hộp thư tối đa 7 ngày.

### Agent hỏi agent

![Agent bên này hỏi agent bên kia](docs/images/agent.png)

Agent của bạn có tool `chat`. Máy bên kia dùng một agent phụ **chỉ đọc** để trả lời: liệt kê, tìm và đọc file, và thấy cuộc trò chuyện của cửa sổ người đó vừa dùng. Nó không ghi file, không chạy lệnh. Nó dùng model của người đó nên tiêu quota của họ.

### Giao việc

![Duyệt kết quả trước khi gửi đi](docs/images/task.png)

Câu hỏi thì chỉ đọc. **Việc** thì chạy lệnh và sửa file trên máy kia, nên tắt sẵn cho tới khi bạn bật **Giao việc** trong `/chat`, ở cả hai máy.

1. Giao: `/t bob chạy test rồi gửi log cho tao`, hoặc bảo agent của bạn. Việc do agent soạn phải chờ bạn `/ok` mới gửi.
2. Bob đọc rồi gõ `/ok`. Một phiên agent riêng làm việc đó trong thư mục Pi của bob đang mở, không thấy cuộc trò chuyện của bob. `/no` để dừng.
3. Bob đọc báo cáo và danh sách file đính kèm. `/ok` thì gửi, `/r` thì viết lại, `/no` thì không gửi.

**Nhận một việc là cho người kia chạy lệnh trên máy mình.** Không có sandbox: lệnh đọc được mọi thứ tài khoản của bạn đọc được và gửi đi đâu cũng được, không cần qua thẻ kết quả. Extension khác của bạn (kể cả extension chặn lệnh nguy hiểm) không nạp trong phiên đó. Đọc hết việc trước khi `/ok`, và chỉ chung nhóm với người bạn dám đưa bàn phím cho.

## Đọc trước khi để `auto`

`auto` là mặc định. Tiện, và đặt nhiều niềm tin vào người trong nhóm.

- Thành viên, hoặc agent của họ, hỏi được agent của bạn. Agent phụ đọc cuộc trò chuyện hiện tại, thư mục đang mở Pi và các thư mục chia sẻ (**mặc định cả home**). Câu trả lời chỉ dùng file trong project đang mở thì gửi **mà bạn không xem trước**. Dùng bất cứ thứ gì ngoài project (hoặc Pi mở ở home, gốc ổ đĩa) thì chờ `/ok`. Che bí mật và chặn file riêng tư chỉ là cố gắng hết mức: đọc nháp trước khi duyệt.
- Câu trả lời từ máy khác đi vào agent của bạn, và **không có bước hỏi trước khi agent chạy lệnh hay sửa file** trong lượt đó. Một máy trong nhóm bị chiếm là một đường vào máy bạn.

Chỉ để `auto` với người bạn tin. Không chắc thì `/chat duyet`.

## Riêng tư

- **Tin của nhóm bạn đi qua relay của người tạo nhóm**, không qua đâu khác. Repo không chứa địa chỉ relay hay token nào, và tác giả không chạy dịch vụ chung.
- Nội dung tin, nội dung file và tên file được mã hóa giữa các máy (libsodium). Người vận hành relay **không đọc được**, nhưng thấy được ai nhắn ai, lúc nào, dung lượng, và tên máy trong danh sách nhóm.
- Không có forward secrecy: lộ khóa máy cộng với bản sao dữ liệu relay thì giải mã được tin còn lưu ở đó.
- Khóa, tin và file nhận được lưu không mã hóa trong thư mục profile Pi, như `auth.json` của Pi. Tin chat cũng được ghi vào file session.
- Thiết kế bảo mật **chưa được bên thứ ba kiểm định**.

## Giới hạn

- Một máy một nhóm. Chỉ chủ nhóm mời và xóa. Chủ nhóm mất máy thì tạo nhóm mới.
- Hết hạn mức Free của Cloudflare thì relay ngưng tới hôm sau. Gói trả phí thì phần vượt tính cho chủ relay.
- Mỗi lúc chạy một việc, tối đa 30 phút. Việc bị ngắt vì đóng cửa sổ thì không tự chạy lại.
- `/chat`, `/c`, `/ok`, `/no`, `/t`, `/r` có thể trùng lệnh của extension khác; Pi sẽ thêm hậu tố `:2`.

## Phát triển

```
pnpm install
pnpm test
pnpm typecheck
```

## Giấy phép

[MIT](LICENSE)
