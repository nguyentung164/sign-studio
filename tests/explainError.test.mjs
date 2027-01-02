import test from "node:test";
import assert from "node:assert/strict";
import { explainError, knownError } from "../src/lib/explainError.ts";

test("backend and iOS messages map to the matching next step", () => {
  const cases = [
    ["APPLE_ID_LOGIN_REQUIRED", /đăng nhập lại/],
    ["APPLE_QUOTA: App ID limit: 3 new IDs required, 2 available. Remove…", /còn 2 App ID nhưng cần thêm 3/],
    ["Conflict with existing app on device (MismatchedApplicationIdentifierEntitlement): …", /Cài song song/],
    ["The previous app was removed, but reinstallation failed: MismatchedApplicationIdentifierEntitlement", /Bản cũ đã gỡ/],
    ["Free app limit reached. Check installed apps before adding another. | x", /đủ số app ký miễn phí/],
    ["Insufficient disk space on E:\\out. Need 900 MiB, available 12 MiB.", /Ổ E:\\out thiếu chỗ: cần 900 MB/],
    ["com.a.vpn: the signing profile lacks required capability com.apple.developer.networking.networkextension. Select", /networking\.networkextension/],
    ["PROFILE_CAPABILITY_MISSING com.a.vpn: NETWORK_EXTENSIONS, AUTOFILL_CREDENTIAL_PROVIDER: Apple (403 Forbidden): capability unavailable", /com\.a\.vpn.*Network Extension, AutoFill Credential Provider/],
    ["Missing a valid profile for extension com.a.widget. Prepare signing again", /tiện ích com\.a\.widget\./],
    ["Apple did not respond within 60 seconds", /Kiểm tra mạng/],
    ["invalid peer certificate: NotValidYet", /ngày giờ/],
    ["HTTP status server error (503 Service Unavailable)", /Máy chủ Apple/],
    ["iOS did not confirm the result. Check the device before retrying. Broken pipe", /Cắm lại máy/],
    ["Encrypted executable: Payload/A.app/A", /mã hóa/],
    ["Error: Installation in progress.", /Đang có một tác vụ/],
  ];
  for (const [raw, expected] of cases) assert.match(explainError(raw, "vi"), expected, raw);
});

test("unknown messages stay intact in both languages", () => {
  assert.equal(knownError("Apple (9999): Something new", "vi"), null);
  assert.equal(explainError("Apple (9999): Something new", "en"), "Apple (9999): Something new");
});
