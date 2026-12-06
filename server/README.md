# OSIN TikTok publishing

Node.js 22+; không cần cài dependency. Chạy `npm start` sau khi sao chép .env.example thành .env.
Giao diện http://localhost:3000; chưa cấu hình vẫn xem được giao diện nhưng không thể OAuth/đăng video.

## Online
Triển khai thư mục server của repo bằng Node web service (Render hoặc Docker). HOST=0.0.0.0.
APP_ORIGIN phải là origin HTTPS thực của hosting, không có đường dẫn.
Đặt TIKTOK_CLIENT_KEY và TIKTOK_CLIENT_SECRET từ app Sandbox vào biến môi trường riêng của hosting, không commit .env.
Đăng ký Redirect URI chính xác: APP_ORIGIN + /auth/callback trong Login Kit.
Bật Login Kit và Content Posting API Direct Post; quyền yêu cầu: user.info.basic,video.publish.
Chưa audit giữ TIKTOK_AUDITED=false. Tài khoản test cần thêm vào Sandbox và đáp ứng giới hạn TikTok.
Sau khi chạy bản thật, xác minh URL hosting mới trên TikTok rồi cập nhật Website URL và video demo cùng domain.

## Phạm vi bản đầu
Đăng ngay một video cục bộ (MP4/MOV/WebM, tối đa 512 MB); chia phần 8 MiB với phần dư ghép cuối.
Không có lịch đăng hay tự đăng nền. Không tải video từ nền tảng khác. Không thêm watermark.
Token chỉ ở RAM phía máy chủ; cookie HttpOnly chứa ID ngẫu nhiên. Không lưu video lên đĩa.
Restart/redeploy làm mất phiên: cần kết nối lại. Chạy MỘT instance, không autoscale.
Bản đầu phù hợp chạy thử Sandbox; trước phục vụ nhiều người cần kho phiên/token bền vững phía server,
rate limiting dùng chung và vận hành theo chính sách lưu trữ dữ liệu thực tế.
Thời lượng/kích thước ảnh được kiểm tra bằng trình duyệt; TikTok kiểm tra codec, fps và file thực.
Không tự retry tạo post hoặc gửi phần upload khi kết quả mạng chưa rõ để tránh đăng trùng.
Nếu upload bị ngắt, dùng nút Kiểm tra trạng thái; không có resume sau reload/restart trong bản đầu.

## Kiểm tra
npm test dùng API TikTok giả lập: OAuth state/session rotation, CSRF, refresh rotation, upload tuần tự,
cô lập tác vụ giữa phiên, giới hạn bài đăng và trạng thái. Không đăng video thật trong test.

## Tài liệu
https://developers.tiktok.com/docs/en/login-kit-web
https://developers.tiktok.com/docs/en/oauth-user-access-token-management
https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post
https://developers.tiktok.com/docs/en/content-posting-api-media-transfer-guide
https://developers.tiktok.com/docs/en/content-sharing-guidelines
