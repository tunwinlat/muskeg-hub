// This test-only translation unit reaches the existing private publisher
// predicate without introducing a production policy override or signing files.
#include "../../packages/shared/src/agent/backend/native/windows/image-admission.cpp"

#include <cstdio>

namespace muskeg::windows {
namespace {

bool CheckPublisher(const AdmittedImage& image, const VendorDescriptor& expected,
                    const VendorDescriptor& other) {
  VendorDescriptor wrong = expected;
  wrong.publisher = other.publisher;
  return trusted(image.handle(), image.path(), expected) &&
      !trusted(image.handle(), image.path(), wrong) &&
      trusted(image.handle(), image.path(), expected);
}

bool CheckHeldFile(const std::wstring& path) {
  Handle writer(CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, 0, nullptr));
  if (writer.value != INVALID_HANDLE_VALUE || GetLastError() != ERROR_SHARING_VIOLATION) return false;
  if (MoveFileExW(path.c_str(), (path + L".renamed").c_str(), 0)) return false;
  return GetLastError() == ERROR_SHARING_VIOLATION;
}

bool CheckVariant(const std::wstring& path, const VendorDescriptor& vendor,
                  const VendorDescriptor& other, const std::wstring& junctionPath) {
  if (AdmitImage(other.vendor, path) || AdmitImage(static_cast<Vendor>(999), path)) return false;
  {
    auto image = AdmitImage(vendor.vendor, path);
    if (!image) { std::puts("FAIL: exact image admission"); return false; }
    if (!CheckPublisher(*image, vendor, other)) {
      std::puts("FAIL: publisher discrimination"); return false;
    }
    if (!CheckHeldFile(path)) { std::puts("FAIL: held-file sharing"); return false; }
  }

  const auto copy = path + L".changed";
  if (!CopyFileW(path.c_str(), copy.c_str(), TRUE)) return false;
  {
    Handle writer(CreateFileW(copy.c_str(), GENERIC_WRITE | GENERIC_READ, 0,
        nullptr, OPEN_EXISTING, 0, nullptr));
    BYTE last = 0;
    DWORD count = 0;
    LARGE_INTEGER offset{};
    offset.QuadPart = -1;
    if (writer.value == INVALID_HANDLE_VALUE ||
        !SetFilePointerEx(writer.value, offset, nullptr, FILE_END) ||
        !ReadFile(writer.value, &last, sizeof(last), &count, nullptr) || count != sizeof(last) ||
        !SetFilePointerEx(writer.value, offset, nullptr, FILE_END)) return false;
    last ^= 1;
    if (!WriteFile(writer.value, &last, sizeof(last), &count, nullptr) || count != sizeof(last)) return false;
  }
  {
    Handle modified(CreateFileW(copy.c_str(), GENERIC_READ, FILE_SHARE_READ,
        nullptr, OPEN_EXISTING, 0, nullptr));
    LARGE_INTEGER size{};
    if (modified.value == INVALID_HANDLE_VALUE || !GetFileSizeEx(modified.value, &size) ||
        static_cast<std::uint64_t>(size.QuadPart) != vendor.size ||
        !pe64(modified.value, vendor.size) || digest(modified.value, vendor)) return false;
  }
  if (AdmitImage(vendor.vendor, copy)) return false;

  const auto hardlink = path + L".linked";
  if (!CreateHardLinkW(hardlink.c_str(), path.c_str(), nullptr)) return false;
  if (AdmitImage(vendor.vendor, hardlink) || AdmitImage(vendor.vendor, path)) return false;
  if (!DeleteFileW(hardlink.c_str()) || !AdmitImage(vendor.vendor, path)) return false;

  const auto name = path.substr(path.rfind(L'\\') + 1);
  const auto throughJunction = junctionPath + L"\\" + name;
  const DWORD junctionAttrs = GetFileAttributesW(junctionPath.c_str());
  if (junctionAttrs == INVALID_FILE_ATTRIBUTES || !(junctionAttrs & FILE_ATTRIBUTE_REPARSE_POINT) ||
      GetFileAttributesW(throughJunction.c_str()) == INVALID_FILE_ATTRIBUTES ||
      AdmitImage(vendor.vendor, throughJunction)) return false;
  return true;
}
}  // namespace
}  // namespace muskeg::windows

int wmain(int argc, wchar_t** argv) {
  using namespace muskeg::windows;
  if (argc != 4) return 1;
  if (!CheckVariant(argv[1], kAntigravity, kMuse, argv[3])) return 2;
  std::puts("PASS: Antigravity exact signer, wrong publisher/vendor, digest, held-file write/rename, hardlink and junction");
  if (!CheckVariant(argv[2], kMuse, kAntigravity, argv[3])) return 3;
  std::puts("PASS: Muse exact signer, wrong publisher/vendor, digest, held-file write/rename, hardlink and junction");
  return 0;
}
