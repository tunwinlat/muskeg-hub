#include "scope-admission.h"

#define SECURITY_WIN32
#include <ntsecapi.h>
#include <sddl.h>
#include <shlobj.h>
#include <userenv.h>

#include <algorithm>
#include <cstddef>
#include <cstdio>
#include <iterator>
#include <vector>

namespace muskeg::windows {
namespace {

void FixtureDiagnostic(const char* stage, unsigned long code) {
#ifdef MUSKEG_SCOPE_FIXTURE_DIAGNOSTICS
  std::fprintf(stderr, "scope fixture: %s (%lu)\n", stage, code);
#else
  static_cast<void>(stage);
  static_cast<void>(code);
#endif
}

struct CloseHandleDeleter {
  void operator()(void* handle) const { CloseHandle(handle); }
};
using Handle = std::unique_ptr<void, CloseHandleDeleter>;

template <typename T>
bool QueryToken(HANDLE token, TOKEN_INFORMATION_CLASS field, T& value) {
  DWORD size = 0;
  return GetTokenInformation(token, field, &value, sizeof(value), &size) != FALSE;
}

bool QueryTokenUser(HANDLE token, TOKEN_USER*& user, BYTE* storage, DWORD storageSize) {
  DWORD size = 0;
  if (!GetTokenInformation(token, TokenUser, storage, storageSize, &size)) return false;
  user = reinterpret_cast<TOKEN_USER*>(storage);
  return true;
}

Handle OpenInteractiveToken() {
  HANDLE raw = nullptr;
  if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &raw)) {
    CloseHandle(raw);
    return {};
  }
  if (GetLastError() != ERROR_NO_TOKEN ||
      !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE, &raw)) return {};
  Handle token(raw);
  TOKEN_ELEVATION_TYPE elevationType{};
  TOKEN_ELEVATION elevation{};
  TOKEN_STATISTICS statistics{};
  DWORD session = 0;
  DWORD processSession = 0;
  DWORD appContainer = 0;
  alignas(TOKEN_USER) BYTE storage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  TOKEN_USER* user = nullptr;
  if (!QueryToken(raw, TokenElevationType, elevationType) ||
      elevationType != TokenElevationTypeDefault ||
      !QueryToken(raw, TokenElevation, elevation) || elevation.TokenIsElevated ||
      !QueryToken(raw, TokenIsAppContainer, appContainer) || appContainer ||
      !QueryToken(raw, TokenSessionId, session) || session == 0 ||
      !ProcessIdToSessionId(GetCurrentProcessId(), &processSession) ||
      session != processSession || IsTokenRestricted(raw) ||
      !QueryToken(raw, TokenStatistics, statistics) ||
      !QueryTokenUser(raw, user, storage, sizeof(storage))) {
    FixtureDiagnostic("token policy", session);
    return {};
  }
  PSECURITY_LOGON_SESSION_DATA logon = nullptr;
  const auto status = LsaGetLogonSessionData(&statistics.AuthenticationId, &logon);
  if (status != 0 || !logon) {
    FixtureDiagnostic("logon session query", static_cast<unsigned long>(status));
    return {};
  }
  const bool interactive = logon->Size >= offsetof(SECURITY_LOGON_SESSION_DATA, Sid) + sizeof(logon->Sid) &&
      logon->Sid &&
      EqualSid(logon->Sid, user->User.Sid) &&
      (logon->LogonType == Interactive || logon->LogonType == CachedInteractive);
  if (!interactive) FixtureDiagnostic("logon session policy", logon->LogonType);
  LsaFreeReturnBuffer(logon);
  return interactive ? std::move(token) : Handle{};
}

std::wstring SidString(PSID sid) {
  LPWSTR raw = nullptr;
  if (!ConvertSidToStringSidW(sid, &raw)) return {};
  std::wstring result(raw);
  LocalFree(raw);
  return result;
}

PSID CopyUserSid(HANDLE token) {
  alignas(TOKEN_USER) BYTE storage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  TOKEN_USER* user = nullptr;
  if (!QueryTokenUser(token, user, storage, sizeof(storage))) return {};
  const DWORD bytes = GetLengthSid(user->User.Sid);
  PSID sid = LocalAlloc(LMEM_FIXED, bytes);
  if (sid && CopySid(bytes, sid, user->User.Sid)) return sid;
  if (sid) LocalFree(sid);
  return nullptr;
}

bool EqualPath(const std::wstring& left, const std::wstring& right) {
  return CompareStringOrdinal(left.c_str(), -1, right.c_str(), -1, TRUE) == CSTR_EQUAL;
}

// Refuse conflicting write/delete opens before walking into a descendant.
// Attribute-only updates are outside Win32 sharing checks.
bool PinDirectory(const std::wstring& path, std::vector<Handle>& pins) {
  HANDLE raw = CreateFileW(path.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (raw == INVALID_HANDLE_VALUE) {
    FixtureDiagnostic("directory open", GetLastError());
    return false;
  }
  Handle handle(raw);
  BY_HANDLE_FILE_INFORMATION info{};
  wchar_t finalPath[MAX_PATH + 5]{};
  const DWORD length = GetFinalPathNameByHandleW(raw, finalPath,
      static_cast<DWORD>(std::size(finalPath)), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (!GetFileInformationByHandle(raw, &info) ||
      !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
      length == 0 || length >= std::size(finalPath) ||
      !EqualPath(finalPath, LR"(\\?\)" + path)) {
    FixtureDiagnostic("directory identity", length);
    return false;
  }
  pins.push_back(std::move(handle));
  return true;
}

bool PinLocalAppData(const std::wstring& path, std::vector<Handle>& pins) {
  if (path.size() < 4 || path.size() >= MAX_PATH ||
      !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
      path[1] != L':' || path[2] != L'\\' ||
      path.find_first_of(L":/*?<>|\"", 2) != std::wstring::npos) return false;
  const auto drive = path.substr(0, 3);
  wchar_t filesystem[16]{};
  if (GetDriveTypeW(drive.c_str()) != DRIVE_FIXED ||
      !GetVolumeInformationW(drive.c_str(), nullptr, 0, nullptr, nullptr, nullptr,
          filesystem, static_cast<DWORD>(std::size(filesystem))) ||
      !EqualPath(filesystem, L"NTFS") || !PinDirectory(drive, pins)) return false;
  for (size_t start = 3; start < path.size();) {
    const size_t end = path.find(L'\\', start);
    const auto component = path.substr(start, end == std::wstring::npos ? end : end - start);
    if (component.empty() || component.back() == L'.' || component.back() == L' ' ||
        !PinDirectory(path.substr(0, end), pins)) return false;
    if (end == std::wstring::npos) return true;
    start = end + 1;
  }
  return false;
}

bool CreatePinnedDirectory(const std::wstring& path, const std::wstring& sddl,
                           std::vector<Handle>& pins) {
  if (path.size() >= MAX_PATH) return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) return false;
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor, FALSE};
  const BOOL created = CreateDirectoryW(path.c_str(), &attributes);
  if (!created) FixtureDiagnostic("directory creation", GetLastError());
  LocalFree(descriptor);
  return created && PinDirectory(path, pins);
}

}  // namespace

struct PreparedScope::State {
  std::vector<Handle> pins;
  std::wstring moniker;
  std::wstring workspace;
  std::wstring providerProfile;
  std::wstring callerLocalAppData;
  PSID sid = nullptr;
  PSID userSid = nullptr;
  bool profileLive = false;

  ~State() {
    if (sid) FreeSid(sid);
    if (userSid) LocalFree(userSid);
  }
};

PreparedScope::PreparedScope(std::unique_ptr<State> state) : state_(std::move(state)) {}
PreparedScope::~PreparedScope() = default;
const std::wstring& PreparedScope::workspace() const { return state_->workspace; }
const std::wstring& PreparedScope::providerProfile() const { return state_->providerProfile; }
const std::wstring& PreparedScope::callerLocalAppData() const { return state_->callerLocalAppData; }
PSID PreparedScope::packageSid() const { return state_->sid; }
PSID PreparedScope::userSid() const { return state_->userSid; }

bool PreparedScope::deleteProfileAfterDrain() {
  if (!state_->profileLive) return true;
  // The API acts on the effective user. Refuse impersonation and require the
  // same admitted interactive process user before deleting this profile.
  const Handle token = OpenInteractiveToken();
  if (!token || !state_->userSid) return false;
  alignas(TOKEN_USER) BYTE storage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  TOKEN_USER* user = nullptr;
  if (!QueryTokenUser(token.get(), user, storage, sizeof(storage)) ||
      !EqualSid(user->User.Sid, state_->userSid)) return false;
  if (FAILED(DeleteAppContainerProfile(state_->moniker.c_str()))) return false;
  state_->profileLive = false;
  return true;
}

std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring& id) {
  if (id.size() != 32 || !std::all_of(id.begin(), id.end(), [](wchar_t c) {
        return (c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f');
      })) return {};
  const Handle token = OpenInteractiveToken();
  if (!token) return {};
  auto scope = std::unique_ptr<PreparedScope>(new PreparedScope(
      std::make_unique<PreparedScope::State>()));
  auto& state = *scope->state_;
  state.userSid = CopyUserSid(token.get());
  if (!state.userSid) return {};
  const auto user = SidString(state.userSid);
  if (user.empty()) return {};
  PWSTR knownFolder = nullptr;
  const auto folderResult = SHGetKnownFolderPath(
      FOLDERID_LocalAppData, KF_FLAG_DEFAULT, token.get(), &knownFolder);
  if (FAILED(folderResult) || !knownFolder || !*knownFolder) {
    FixtureDiagnostic("known folder", static_cast<unsigned long>(folderResult));
    CoTaskMemFree(knownFolder);
    return {};
  }
  const std::wstring localAppData(knownFolder);
  CoTaskMemFree(knownFolder);

  if (!PinLocalAppData(localAppData, state.pins)) {
    FixtureDiagnostic("known folder path policy", 0);
    return {};
  }

  state.callerLocalAppData = localAppData;

  // One reservation, created atomically with its private ACL. An occupied
  // name stays refused after both clean termination and abrupt death.
  const auto scopePath = localAppData + L"\\MuskegHubNativeScope-" + id;
  const auto ownerAcl = L"O:" + user + L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + user + L")";
  if (!CreatePinnedDirectory(scopePath, ownerAcl, state.pins)) return {};

  state.moniker = L"MuskegHub.Native." + id;
  PSID derived = nullptr;
  if (FAILED(DeriveAppContainerSidFromAppContainerName(state.moniker.c_str(), &derived))) return {};
  const auto package = SidString(derived);
  FreeSid(derived);
  if (package.empty()) return {};

  state.workspace = scopePath + L"\\workspace";
  state.providerProfile = scopePath + L"\\profile";
  // Root access permits listing, traversal and creating children. Attribute
  // writes, extended attribute writes, DELETE and ACL edits are omitted.
  // The inherit-only ACE grants ordinary file modification to descendants.
  // Owner Rights suppresses implicit WRITE_DAC on roots and descendants.
  const auto rootAcl = ownerAcl + L"(A;OICI;RC;;;OW)(A;;0x1200af;;;" + package +
      L")(A;OICIIO;0x1301bf;;;" + package + L")S:(ML;OICI;NW;;;LW)";
  if (!CreatePinnedDirectory(state.workspace, rootAcl, state.pins) ||
      !CreatePinnedDirectory(state.providerProfile, rootAcl, state.pins)) return {};
  // Never adopt existing profiles or call Delete on a profile we didn't create.
  const auto profileResult = CreateAppContainerProfile(state.moniker.c_str(), L"Muskeg Hub Native Scope",
      L"Single-use native provider scope", nullptr, 0, &state.sid);
  if (FAILED(profileResult)) {
    FixtureDiagnostic("profile creation", static_cast<unsigned long>(profileResult));
    return {};
  }
  state.profileLive = true;
  if (SidString(state.sid) != package) {
    scope->deleteProfileAfterDrain();
    return {};
  }
  return scope;
}

}  // namespace muskeg::windows
