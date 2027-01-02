# SignStudio — Các tình huống khi cài IPA sau đăng nhập

Phạm vi là bản Windows đang phát triển, ưu tiên Apple ID. Người dùng đã xác nhận đăng nhập thành công. Đây là đặc tả và bộ ca kiểm thử. Phần [Trạng thái triển khai](#trạng-thái-triển-khai) ghi rõ ca nào đã làm, đã kiểm tra tới đâu và còn thiếu gì. Mỗi dòng là một ca kiểm thử, cột cuối là điều kiện đạt. Không thể liệt kê cố định mọi mã lỗi Apple, iOS và tweak bên thứ ba. Ca cuối xử lý lỗi ngoài danh sách.

## Quyết định mặc định

Người dùng chọn IPA và thiết bị rồi bấm **Cài**. App quét toàn bộ hàng đợi trước khi tạo tài nguyên Apple. Mỗi cặp IPA và thiết bị có kết quả riêng. Chỉ hỏi khi cần xác thực, chọn đích chưa rõ, chấp nhận mất chức năng, tạo bản riêng ngoài dự kiến, hạ phiên bản, thu hồi chứng chỉ hoặc gỡ app. Không tự gỡ, tự thu hồi hay tự chuyển tài khoản.

**Ví dụ** — iPad có 2/3 app miễn phí, team còn 2 App ID. IPA mới có widget và tiện ích chia sẻ, cả ba ID đều chưa đăng ký. Còn chỗ cài 1 app nhưng thiếu 1 ID. Cho chọn bỏ một tiện ích tùy chọn hoặc chờ. Chưa tạo bất kỳ ID nào khi người dùng chưa quyết định. Nếu app chính đã có ID dùng lại được thì chỉ cần 2 ID mới.

## 1. Đầu vào và chọn cách cài

| Ca | Điều kiện | Kết quả cần đạt |
|---|---|---|
| 01 | IPA mới, tương thích, đủ hạn mức | Tự chuẩn bị bộ ký, ký, cài đúng máy, ghi phiên bản và hạn dùng. Không hỏi tệp chứng chỉ. |
| 02 | IPA đã ký sẵn, người dùng chọn cài trực tiếp | Kiểm tra chữ ký, profile, máy đích, hạn và các bundle con trong phạm vi có thể. Giữ nguyên tệp, không gọi Apple để tạo tài nguyên. |
| 03 | Cài trực tiếp nhưng chữ ký không phù hợp, hoặc có yêu cầu sửa IPA | Giải thích lý do và đề xuất Ký & Cài nếu đủ điều kiện. Không tự bỏ tùy chỉnh. |
| 04 | Chọn bộ ký thủ công, khóa .p8 hoặc Apple ID | Hiển thị nguồn ký và team thực tế. Không dùng lẫn khóa từ preset hoặc tài khoản trước. |
| 05 | Chỉ xuất IPA | Không cài hay đăng ký máy ngầm. Nếu cần profile có UDID, cho chọn máy hoặc bộ ký phù hợp. |
| 06 | Đường dẫn mất, tệp đang tải, link trả HTML, GitHub chỉ có tweak | Dừng trước bước Apple. Cho tải lại, chọn lại IPA gốc hoặc chọn bản phát hành có IPA. |
| 07 | ZIP hỏng, thiếu hoặc nhiều app chính, plist lỗi, thiếu executable, ID sai | Nêu thành phần lỗi. Không tự đoán app chính hoặc cấp ID. |
| 08 | Đường dẫn giải nén vượt thư mục, liên kết nguy hiểm, gói phình bất thường | Chặn giải nén không an toàn, giới hạn dung lượng, dọn riêng thư mục tạm của tác vụ. |
| 09 | Executable chính hoặc thành phần cần ký còn mã hóa | Nêu tệp bị ảnh hưởng. Yêu cầu bản hợp lệ có quyền sử dụng và có thể ký lại. |
| 10 | Sai nền tảng, simulator, kiến trúc CPU, dòng máy, iOS tối thiểu hoặc capability phần cứng | Chặn đúng máy không tương thích. Sửa số phiên bản tối thiểu không bảo đảm mã chạy được. |
| 11 | Thiếu chỗ trên PC, thư mục tạm hoặc đích xuất không ghi được | Ước lượng cả giải nén, bản ký và tệp xuất, kiểm tra từng ổ. Cho đổi thư mục, không ghi đè IPA gốc. |
| 12 | IPA, tweak hoặc preset thay đổi sau khi quét | Hủy kết quả kiểm tra và bản thử lại cũ. Quét lại trước khi ký. |

## 2. Thiết bị và tài khoản

| Ca | Điều kiện | Kết quả cần đạt |
|---|---|---|
| 13 | Không có máy, chỉ thấy Bluetooth hoặc thiếu dịch vụ Apple trên Windows | Phân biệt không thấy USB với lỗi dịch vụ. Hướng dẫn kiểm tra cáp dữ liệu và dịch vụ, cho quét lại. |
| 14 | Máy khóa, chưa tin cậy, ghép đôi hết hiệu lực | Hướng dẫn mở khóa, Tin cậy và ghép lại. Giữ nguyên hàng đợi. |
| 15 | Nhiều máy, hai máy trùng tên, đổi cáp giữa chừng | Khóa đích theo UDID, hiển thị tên và phần cuối ID. Không chuyển sang máy vừa cắm. |
| 16 | iPhone/iPad thiếu chỗ hoặc không đọc được dung lượng | Thiếu chắc chắn thì dừng. Không đọc được thì ghi chưa xác định và xử lý phản hồi iOS. |
| 17 | MDM, giới hạn tổ chức hoặc chính sách thiết bị từ chối cài | Nêu chính sách khi có bằng chứng, hướng dẫn liên hệ quản trị viên. Không lặp cài. |
| 18 | Phiên còn hạn, tài khoản thuộc đúng một team | Tiếp tục im lặng. Lấy hạn mức theo loại team, không suy từ email. |
| 19 | Nhiều team, đổi tài khoản, đổi team hoặc mất quyền | Ưu tiên team của bản đã cài nếu vẫn được phép. Hỏi khi không rõ, kiểm tra lại khóa, ID và dữ liệu trước khi đổi. |
| 20 | Hết phiên trước hoặc giữa bước Apple, cần 2FA, sai mã, hủy | Tạm dừng tác vụ phụ thuộc. Sau đăng nhập đúng team, đọc lại trạng thái rồi tiếp tục từ bước chưa xong. Hủy thì không tạo thêm tài nguyên. |
| 21 | Apple yêu cầu chấp nhận điều khoản, xác minh tài khoản, thành viên hết hạn hoặc thiếu quyền | Nêu yêu cầu chính xác của Apple, cho kiểm tra lại sau xử lý. Không tự chuyển sang team miễn phí. |
| 22 | Mất mạng, dịch vụ nhận dạng máy lỗi, Apple trả 429/5xx, máy lệch giờ | Tách nguyên nhân. Thử lại có giới hạn với lỗi tạm, tôn trọng Retry-After. Không lặp đăng nhập hoặc gửi mã liên tục. |
| 23 | Thiết bị đã đăng ký, mới, bị vô hiệu hóa, đang chờ hoặc hết hạn mức | Dùng lại UDID hợp lệ, chỉ đăng ký máy mới đã chọn. Báo máy bị chặn, không tự xóa máy khác. |
| 24 | Đăng xuất hoặc đổi khóa khi đang cài | Khóa thao tác đổi trong giai đoạn không thể ngắt an toàn hoặc hủy có kiểm soát. Xóa quyền thử lại gắn phiên cũ. |

## 3. Bản mới, cập nhật và dữ liệu

| Ca | Điều kiện | Kết quả cần đạt |
|---|---|---|
| 25 | Cài lần đầu, ID gốc chưa thuộc team | Chọn ID ổn định theo team, hiển thị ID thực và lưu ánh xạ. Kiểm tra độ dài, ký tự, hậu tố extension. |
| 26 | Cài lại, gia hạn hoặc nâng cấp cùng định danh ký tương thích | Dùng lại ID thực và team, cài đè không gỡ. Kiểm thử dữ liệu mẫu trước/sau, không cam kết giữ mọi phiên đăng nhập. |
| 27 | Cùng phiên bản và build | Nếu nội dung, tùy chỉnh, bộ ký không đổi và chưa cần gia hạn thì cho bỏ qua. Vẫn cho cài lại, không suy từ số phiên bản một mình. |
| 28 | Hạ phiên bản | Cảnh báo dữ liệu có thể không tương thích, yêu cầu xác nhận, không gỡ nếu iOS từ chối. |
| 29 | Đã có bản App Store, Sideloadly hoặc ký bằng team khác | So ID thực và định danh ký nếu đọc được. Ưu tiên dùng lại đúng bản, nếu xung đột cho cài song song bằng ID mới hoặc hủy. |
| 30 | Người dùng muốn nhân bản | Tạo ID riêng ổn định cho từng bản, hiển thị tên, số slot và App ID cần thêm. Tách lịch gia hạn. |
| 31 | ID nhập tay hoặc ID tự sinh trùng, không đăng ký được | ID thủ công thì yêu cầu sửa. Với ID tự sinh, đề xuất ID hợp lệ khác, không âm thầm tách khỏi bản đã cài. |
| 32 | Không đọc được danh sách app hoặc team của bản cũ | Hiển thị trạng thái chưa xác định. Chỉ thử cài không gỡ, phân loại phản hồi từ iOS. |
| 33 | iOS báo MismatchedApplicationIdentifierEntitlement | Không lặp với cùng cấu hình. Cho đổi bộ ký, cài riêng hoặc gỡ có xác nhận riêng từng máy, cảnh báo mất dữ liệu. |
| 34 | Người dùng đã chọn gỡ nhưng máy khóa app, gỡ thất bại hoặc gỡ xong cài lỗi | Xác minh app còn hay mất, báo chính xác bước đã hoàn thành, giữ bản ký để thử lại nếu hợp lệ. Không hứa khôi phục khi chưa có sao lưu. |

## 4. Hạn mức, chứng chỉ, hồ sơ và extension

Với [Personal Team theo Apple](https://developer.apple.com/support/compare-memberships/), phân biệt 3 app trên mỗi thiết bị, 10 App ID và 3 thiết bị đăng ký, với chu kỳ 7 ngày theo tài nguyên. Hồ sơ có hạn 7 ngày từ khi cấp. Không áp các số này cho mọi team. Không suy thời điểm mở lại hạn mức nếu Apple không cung cấp dữ liệu.

| Ca | Điều kiện | Kết quả cần đạt |
|---|---|---|
| 35 | Đủ 3 app miễn phí trên máy | Phân biệt cập nhật đúng app với cài thêm. Với app mới, hướng dẫn giải phóng chỗ, không tự gỡ. Tính cả app do công cụ khác cài khi xác định được. |
| 36 | Không đủ App ID cho cả lô | Tính hợp các ID mới theo team, trừ ID đã dùng lại. Cho chọn ưu tiên, bỏ extension tùy chọn hoặc chờ. Gỡ app không đồng nghĩa giải phóng ID ngay. |
| 37 | Không biết số chỗ còn lại | Hiện số ID cần, ghi hạn mức chưa rõ. Khi Apple từ chối, dừng các tác vụ cùng phụ thuộc, giữ những ID đã tạo để dùng lại. |
| 38 | Có chứng chỉ hợp lệ và khóa riêng khớp | Xác minh có thể dùng khóa và đúng team trước khi tái sử dụng. Không cấp lại mỗi lần cài. |
| 39 | Thiếu khóa riêng, kho khóa bị khóa, chứng chỉ hết hạn hoặc bị thu hồi | Phân biệt lỗi đọc tạm với mất khóa thật. Thử khôi phục truy cập, chỉ xin chứng chỉ mới nếu cần và được phép. |
| 40 | Hết lượt chứng chỉ | Hiển thị tên máy, chứng chỉ và tác động tới app khác. Mặc định hủy, chỉ thu hồi đúng mục được xác nhận. |
| 41 | Apple đã tạo tài nguyên nhưng phản hồi mất hoặc ghi xuống đĩa lỗi | Đối chiếu lại thiết bị, ID, chứng chỉ và khóa trước khi tạo tiếp. Không tự thu hồi để hoàn tác. |
| 42 | Profile thiếu, hết hạn, sai loại, sai team, ID, chứng chỉ hoặc UDID | Tự xin lại đúng hồ sơ khi dùng Apple. Với bộ ký thủ công nêu chính xác thành phần thiếu. Kiểm tra lại trước khi ký. |
| 43 | Không có extension | Chỉ chuẩn bị tài nguyên cho app chính. Không yêu cầu thêm ID vì có framework hoặc dylib. |
| 44 | Có widget, Share, Notification Service, bàn phím, Watch hoặc App Clip | Liệt kê từng thành phần được hỗ trợ, phụ thuộc và chức năng sẽ mất. Với mỗi target giữ lại, kiểm tra ID, profile và quyền riêng phù hợp. Chặn target bắt buộc chưa hỗ trợ. |
| 45 | App Groups, Keychain Groups, Push, iCloud, Associated Domains hoặc quyền đặc biệt không được cấp | So quyền yêu cầu với profile của từng target. Chặn nếu bắt buộc, hỏi nếu có thể bỏ. Nêu nguy cơ mất thông báo, chia sẻ dữ liệu hoặc đăng nhập. |
| 46 | Đổi Bundle ID của app có extension | Đồng bộ ID con, tham chiếu tới app mẹ và nhóm được cấp phép. Kiểm tra lại quan hệ trước khi ký. |

## 5. Ký, truyền tệp và nhận kết quả

| Ca | Điều kiện | Kết quả cần đạt |
|---|---|---|
| 47 | Tweak sai kiến trúc, thiếu framework, trùng thư viện hoặc bản vá không khớp | Nêu tệp và phụ thuộc lỗi trước khi cấp tài nguyên nếu phát hiện được. Cho thử bản gốc, không tự bỏ tweak. |
| 48 | Lỗi ký thành phần lồng nhau, đóng gói hoặc chữ ký sai | Ký từ trong ra ngoài, xác minh bản cuối. Báo đúng đường dẫn và bước lỗi, không truyền bản dở. |
| 49 | Rút cáp, khóa máy hoặc lỗi truyền trước khi gửi lệnh cài | Dọn tệp tạm khi có thể, chờ đúng máy, truyền lại bản ký hợp lệ mà không xin thêm profile. |
| 50 | Rút cáp, timeout hoặc app desktop đóng sau khi đã gửi lệnh cài | Đánh dấu chưa rõ kết quả. Khi kết nối lại, kiểm tra ID, build và bằng chứng mới. Nếu cùng build chưa thể phân biệt thì hỏi người dùng, không cài lặp. |
| 51 | iOS báo DeviceNotProvisioned hoặc ApplicationVerificationFailed | Kiểm tra lần lượt UDID, thời hạn, chứng chỉ, chữ ký và quyền từng bundle. Chỉ ký lại khi đã sửa nguyên nhân. |
| 52 | Bấm Cài hai lần, hủy khi đang chạy | Chỉ nhận một tác vụ. Hủy trước khi gửi thì dừng an toàn. Sau khi gửi, ghi nhận cần đối soát và không khẳng định đã hủy trên máy. |
| 53 | Thử lại trong 30 phút, quá hạn, bản ký bị thay cùng ID hoặc tài khoản đã đổi | Kiểm tra dấu vân tay bản ký, đầu vào, tùy chọn, team, chứng chỉ, hạn và UDID ở backend. Sai hoặc hết hạn thì tạo kế hoạch mới. |
| 54 | Một IPA lỗi trong lô hoặc một máy lỗi trong nhiều máy | Tiếp tục phần độc lập. Ví dụ 2 IPA × 2 máy có 3 thành công thì chỉ thử lại 1 cặp. Không tính cả IPA là thất bại hoàn toàn. |
| 55 | Hai tác vụ cùng ID, trùng đích hoặc cùng dùng profile | Gộp bản giống hệt, hỏi chọn khi khác build trên cùng máy, khóa cấp phát theo team và ID. Không dọn profile còn tác vụ sử dụng. |
| 56 | Mở lại app sau lỗi hoặc máy tính mất điện | Khôi phục nhật ký tối thiểu, đối soát các thao tác đã gửi. Cho tiếp tục phần dở sau khi xác minh tệp và tài khoản. |

## 6. Sau cài và gia hạn

| Ca | Điều kiện | Kết quả cần đạt |
|---|---|---|
| 57 | iOS xác nhận cài thành công | Hiện tên máy, ID thực, build, nguồn ký và thời hạn. Tách trạng thái đã cài khỏi đã mở thành công. |
| 58 | Chưa bật Developer Mode hoặc iOS yêu cầu tin cậy nhà phát triển | Chỉ hướng dẫn khi phù hợp với kiểu ký và thông báo trên máy. Không nhầm với Tin cậy máy tính qua USB. |
| 59 | App văng, không mở, mất push, đăng nhập hoặc widget | Phân biệt lỗi xác minh với crash và mất quyền. Cho xem log đã lọc, thử bản không tweak hoặc khôi phục cấu hình trước, không tự gỡ. |
| 60 | Sắp hết hạn, hết hạn hoặc chứng chỉ bị thu hồi sớm | Dựa trên hạn thực của bộ ký và các target. Cho ký lại đúng ID, team và máy. Cảnh báo khi không thể tiếp tục bằng cùng định danh. |
| 61 | Đã bật tự gia hạn nhưng PC ngủ, máy vắng, nguồn IPA mất hoặc phiên hết hạn | Ghi đang chờ và lý do, nhắc trước hạn, tiếp tục khi đủ điều kiện. Không tự thay IPA hoặc tự thu hồi chứng chỉ. |
| 62 | Bản trên máy đã được cập nhật ngoài SignStudio hoặc người dùng đã gỡ | Đối chiếu trước khi gia hạn, tránh hạ bản hay tự cài lại app đã gỡ. Cho liên kết nguồn mới hoặc ngừng quản lý. |
| 63 | Mã lỗi chưa biết ở bất kỳ bước nào | Lưu bước, mã gốc, máy và tác động đã xảy ra. Che email, UDID, token, khóa, mật khẩu và 2FA khi xuất log. Cho sao chép chẩn đoán, không tự lặp thao tác có tác dụng phụ. |

## Ưu tiên triển khai và kiểm thử

| Mức | Việc cần làm | Tiêu chí |
|---|---|---|
| P0 | Quét cả lô trước khi thay đổi tài khoản, tính ID từng target và kiểm tra tương thích | Với IPA lỗi cục bộ, số lệnh tạo tài nguyên cho IPA đó bằng 0. Kiểm thử profile riêng cho 2 extension, hết hạn mức và ID dùng chung. |
| P0 | Giữ đúng định danh, bảo vệ dữ liệu, khóa bản thử lại | Kiểm thử nâng cấp có dữ liệu mẫu, đổi team, thay tệp cùng ID và mất kết nối sau khi gửi. Không gỡ hoặc thu hồi khi chưa xác nhận. |
| P1 | Lưu kết quả từng cặp, phục hồi phiên và chuẩn hóa lỗi | Mô phỏng lỗi ở từng bước gọi Apple, chạy lại không tạo trùng. Thử lô 2 × 2, đóng mở app và kiểm tra log đã che thông tin. |
| P2 | Lịch sử và gia hạn tự nguyện | Thử thời gian giả lập, mất nguồn, máy vắng, người dùng gỡ app và bản mới hơn từ bên ngoài. |

Dùng giả lập cho hết hạn mức, thu hồi, mất kết nối và lỗi dịch vụ. Trên máy thử dùng IPA có quyền sử dụng với dữ liệu mẫu, kiểm tra cài mới, cập nhật giữ dữ liệu, mở app, extension và gia hạn. Không dùng dữ liệu cá nhân để thử gỡ hoặc thu hồi.

## Trạng thái triển khai

Cập nhật 02/01/2027. **Chưa ca nào được thử bằng cách cài IPA thật lên iPhone/iPad với tài khoản Apple thật.** Các mức kiểm tra bên dưới là những gì đã chạy.

| Ca | Trạng thái | Cách xử lý | Đã kiểm tra bằng |
|---|---|---|---|
| 01–04, 12 | Xong | Quét cả lô trước khi gọi Apple, dấu vân tay nội dung IPA và tweak, không trộn khóa thủ công với Apple | Test điều phối, chuỗi ký IPA tự dựng |
| 05 | Xong | Xuất IPA không cài và không đăng ký máy ngầm | Test điều phối một phần |
| 06–11 | Xong | Chặn HTML, ZIP hỏng, nhiều app, đường dẫn nguy hiểm, IPA mã hóa, simulator, sai CPU, thiếu chỗ | Test Rust |
| 13–16 | Xong | Khóa theo UDID, đọc dung lượng trống, phân biệt lỗi dịch vụ | Đọc iPad thật, test điều phối |
| 17 | Một phần | Dịch lỗi chính sách của iOS. Chưa có máy MDM để thử | Test dịch lỗi |
| 18–21, 23–24 | Xong | Chạy tiếp sau đăng nhập lại đúng team, khóa đổi tài khoản khi đang cài | Test điều phối, giao diện giả lập |
| 22 | Xong | Chỉ lặp lại lệnh đọc, tối đa 2 lần. Lệnh làm thay đổi tài khoản chỉ gửi một lần | Test Rust |
| 25–30, 32–34 | Xong | Nhận lại bản cùng team do công cụ khác ký, cài bản riêng có tên và ID riêng, không tự gỡ | Test điều phối, giao diện giả lập |
| 31 | Một phần | ID tự sinh bị từ chối thì báo lỗi Apple, người dùng chọn Cài thành bản riêng. Chưa tự đề xuất | — |
| 35 | Xong | Đếm app ký Development của team đang dùng, chỉ cảnh báo vì iOS không cho biết team nào miễn phí | Đọc iPad thật, test điều phối |
| 36 | Xong | Thiếu App ID thì đề nghị bỏ tiện ích từ cuối hàng đợi, sau đó chia theo thứ tự ưu tiên | Test điều phối, giao diện giả lập |
| 37 | Một phần | Không rõ hạn mức thì vẫn thử. Apple từ chối một IPA thì các IPA sau vẫn được thử | — |
| 38–43, 46 | Xong | Đối chiếu khóa, chứng chỉ, hồ sơ, UDID. Hỏi trước khi thu hồi | Test Rust |
| 44 | Xong | Hồ sơ và quyền riêng cho từng extension. Watch App và App Clip phải bỏ trước khi ký | Chuỗi ký IPA tự dựng |
| 45 | Một phần | Chặn quyền bắt buộc, hỏi chung trước khi cài, ghi từng quyền bị mất vào Log | Test Rust |
| 47–48 | Xong | Kiểm tra thư viện thiếu trước khi cấp tài nguyên, ký cả Mach-O lẻ trong bundle của tweak, xác minh bản cuối | Chuỗi ký IPA tự dựng |
| 49 | Một phần | Thử lại bằng bản đã ký. Chưa tự chờ cắm lại máy | Giao diện giả lập |
| 50, 52–54 | Xong | Ghi bản có trên máy trước khi cài, đối soát khi cắm lại, kết quả theo từng cặp | Test Rust, giao diện giả lập |
| 51 | Xong | Báo nguyên nhân và bước tiếp theo | Test dịch lỗi |
| 55 | Xong | Chặn hai IPA cùng đích. Chưa tự gộp hai bản giống hệt | Test điều phối |
| 56 | Một phần | Khôi phục từng lần cài dở từ danh sách. Chưa lưu cả hàng đợi | Test Rust |
| 57–58 | Xong | Ghi máy, ID, bản và thời hạn. Hướng dẫn Chế độ nhà phát triển | Giao diện giả lập |
| 59 | Một phần | Nút bỏ tweak và Syslog. Không tự phát hiện app văng | — |
| 60–62 | Xong | Gia hạn đúng ID và team, chỉ khi Apple cấp hạn mới. Nhắc khi máy vắng. Phát hiện app đã gỡ hoặc đổi bản | Test Rust, giao diện giả lập |
| 63 | Xong | Lỗi lạ giữ nguyên văn, che thông tin khi sao chép log | Test dịch lỗi, test che log |

**Giữ thông báo đẩy** (mọi IPA, cần tài khoản trả phí). App giữ Bundle ID gốc, ký bằng Distribution với App ID riêng của team có quyền Push. Extension dùng chung App ID và App Group với app chính. Máy đang có bản ký bằng App ID khác thì hỏi trước khi gỡ. Cách ký này đã nhận được thông báo thật với RyukGram 2.2.0 khi ký trên macOS. Bước tạo chứng chỉ và hồ sơ bằng phiên Apple ID mới kiểm tra bằng giả lập.

Chưa làm vì cần chứng minh khôi phục được dữ liệu trên máy thật trước: tạm vô hiệu hóa app và sao lưu như AltStore.

Với cài lại cùng bản (gồm gia hạn), nếu mất kết nối giữa chừng thì không có bằng chứng để phân biệt, nên app vẫn hỏi người dùng.

Chạy lại kiểm thử: `pnpm test`, `cargo test --lib`. Test cần thiết bị hoặc kho khóa: `cargo test --lib -- --ignored`.

## Tham khảo hành vi công khai

- [Sideloadly](https://sideloadly.io/) cho đổi Bundle ID, chọn bỏ từng extension và lập lịch ký lại. Áp dụng thành lựa chọn khi cần, giữ luồng bình thường một nút.
- [AltStore về App ID](https://faq.altstore.io/altstore-classic/app-ids) giải thích chi phí extension và thời điểm ID hết hạn. [AltStore về kích hoạt](https://faq.altstore.io/altstore-classic/activating-apps) mô tả sao lưu, gỡ và khôi phục. Chỉ đề xuất tính năng tương tự khi đã chứng minh khôi phục được dữ liệu trên thiết bị hỗ trợ.
- [Apple về Personal Team](https://developer.apple.com/support/compare-memberships/), [lỗi cài và nâng cấp TN2319](https://developer.apple.com/library/archive/technotes/tn2319/) và [Developer Mode](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device) là căn cứ phân loại. TN2319 là tài liệu lưu trữ, cần đối chiếu lỗi thực trên iOS đích.
