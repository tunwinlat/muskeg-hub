#include "../scope-admission.h"
#include <sddl.h>
#include <shlobj.h>
#include <string>
#include <vector>

// Run only under a fresh disposable Windows profile. CREATE_NEW refuses to
// overwrite any existing registry; this fixture never deletes it.
int wmain(int argc, wchar_t** argv) {
  if (argc != 2 || std::wstring(argv[1]) != L"--disposable-profile") return 2;
  auto first = muskeg::windows::OpenStatusRegistryAnchor();
  if (!first || muskeg::windows::OpenStatusRegistryAnchor()) return 3;
  PWSTR folder = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, nullptr, &folder)) || !folder) return 4;
  const std::wstring path = std::wstring(folder) + L"\\MuskegHubStatusRegistry\\status.registry";
  CoTaskMemFree(folder);
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 5;
  DWORD needed = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &needed);
  std::vector<BYTE> user(needed);
  if (!needed || !GetTokenInformation(token, TokenUser, user.data(), needed, &needed)) { CloseHandle(token); return 6; }
  CloseHandle(token);
  LPWSTR sid = nullptr;
  if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid, &sid)) return 7;
  const std::wstring sddl = std::wstring(L"O:") + sid + L"D:P(A;;FA;;;SY)(A;;FA;;;" + sid + L")";
  LocalFree(sid);
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) return 8;
  SECURITY_ATTRIBUTES attrs{sizeof(attrs), descriptor, FALSE};
  HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, &attrs, CREATE_NEW, FILE_FLAG_WRITE_THROUGH, nullptr);
  LocalFree(descriptor);
  if (file == INVALID_HANDLE_VALUE) return 9;
  const char data[] = "synthetic";
  DWORD written = 0;
  const bool wrote = WriteFile(file, data, sizeof(data) - 1, &written, nullptr) &&
      written == sizeof(data) - 1 && FlushFileBuffers(file);
  CloseHandle(file);
  if (!wrote) return 10;
  std::vector<unsigned char> bytes;
  if (!first->readSnapshot(bytes) || std::string(bytes.begin(), bytes.end()) != "synthetic") return 11;
  first.reset();
  auto reopened = muskeg::windows::OpenStatusRegistryAnchor();
  if (!reopened || !reopened->readSnapshot(bytes) || std::string(bytes.begin(), bytes.end()) != "synthetic") return 12;
  const std::vector<unsigned char> expected = bytes;
  const std::vector<unsigned char> replacement{'n','e','w'};
  HANDLE blocker = CreateFileW(path.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (blocker == INVALID_HANDLE_VALUE) return 17;
  const auto blocked = reopened->attemptSnapshotReplacement(expected, replacement);
  CloseHandle(blocker);
  if (blocked != muskeg::windows::StatusPublication::Rejected) return 18;
  if (reopened->attemptSnapshotReplacement(replacement, expected) != muskeg::windows::StatusPublication::Rejected ||
      !reopened->readSnapshot(bytes) || bytes != expected) return 13;
  const auto result = reopened->attemptSnapshotReplacement(expected, replacement);
  if (result != muskeg::windows::StatusPublication::RenameReturnedAndVerified) return 14;
  if (reopened->readSnapshot(bytes)) return 15;
  reopened.reset();
  auto after = muskeg::windows::OpenStatusRegistryAnchor();
  if (!after || !after->readSnapshot(bytes) || bytes != replacement) return 16;
  return 0;
}
