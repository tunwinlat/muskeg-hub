#include "scope-admission.h"
#include "status-snapshot-policy.h"

#define SECURITY_WIN32
#include <ntsecapi.h>
#include <aclapi.h>
#include <cstring>
#include <sddl.h>
#include <shlobj.h>
#include <userenv.h>

#include <algorithm>
#include <cstddef>
#include <cstdio>
#include <iterator>
#include <utility>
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
bool PinDirectory(const std::wstring& path, std::vector<Handle>& pins, bool readOwner = false) {
  HANDLE raw = CreateFileW(path.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | (readOwner ? READ_CONTROL : 0),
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

bool SameId(const FILE_ID_INFO& a, const FILE_ID_INFO& b) {
  return a.VolumeSerialNumber == b.VolumeSerialNumber &&
      std::memcmp(&a.FileId, &b.FileId, sizeof(a.FileId)) == 0;
}

bool FileIdentity(HANDLE handle, FILE_ID_INFO& id) {
  return GetFileInformationByHandleEx(handle, FileIdInfo, &id, sizeof(id)) != FALSE;
}

bool OwnedBy(HANDLE handle, PSID expected) {
  PSID owner = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  const DWORD result = GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
      &owner, nullptr, nullptr, nullptr, &descriptor);
  const bool matches = result == ERROR_SUCCESS && owner && EqualSid(owner, expected);
  if (descriptor) LocalFree(descriptor);
  return matches;
}

bool ValidId(const std::wstring& id) {
  return id.size() == 32 && std::all_of(id.begin(), id.end(), [](wchar_t c) {
    return (c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f');
  });
}

bool ValidWorkspaceId(const std::wstring& id) {
  return !id.empty() && id.size() <= 128 && std::all_of(id.begin(), id.end(), [](wchar_t c) {
    return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') ||
        (c >= L'0' && c <= L'9') || c == L'-' || c == L'_';
  });
}

// Fixed-width UTF-16 and Win32 file IDs. Recovery compares the complete
// record against the current trusted inputs and observed file identities.
struct LaunchReceiptV1 {
  FILE_ID_INFO directory{};
  FILE_ID_INFO lease{};
  wchar_t launchId[32]{};
  wchar_t workspaceId[128]{};
  wchar_t owner[187]{};
  WORD version = 1;
};
static_assert(sizeof(LaunchReceiptV1) == 744);

LaunchReceiptV1 ExpectedReceipt(const std::wstring& workspaceId, const std::wstring& launchId,
                                const std::wstring& owner, const FILE_ID_INFO& directory,
                                const FILE_ID_INFO& lease) {
  LaunchReceiptV1 receipt{};
  receipt.directory = directory;
  receipt.lease = lease;
  workspaceId.copy(receipt.workspaceId, std::size(receipt.workspaceId));
  launchId.copy(receipt.launchId, std::size(receipt.launchId));
  owner.copy(receipt.owner, std::size(receipt.owner));
  return receipt;
}

Handle WriteReceiptFile(const std::wstring& path, const void* value, DWORD size) {
  if (path.size() >= MAX_PATH) return {};
  const HANDLE raw = CreateFileW(path.c_str(), GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL,
      0, nullptr, CREATE_NEW,
      FILE_FLAG_WRITE_THROUGH | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (raw == INVALID_HANDLE_VALUE) {
    FixtureDiagnostic("receipt create", GetLastError());
    return {};
  }
  Handle file(raw);
  DWORD written = 0;
  if (!WriteFile(raw, value, size, &written, nullptr) || written != size ||
      !FlushFileBuffers(raw)) {
    FixtureDiagnostic("receipt write or flush", GetLastError());
    return {};
  }
  return file;
}

bool VerifyOwnedFile(HANDLE file, const std::wstring& path, PSID owner, FILE_ID_INFO& identity) {
  BY_HANDLE_FILE_INFORMATION info{};
  wchar_t finalPath[MAX_PATH + 5]{};
  const DWORD length = GetFinalPathNameByHandleW(file, finalPath,
      static_cast<DWORD>(std::size(finalPath)), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  return GetFileInformationByHandle(file, &info) &&
      !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) &&
      info.nNumberOfLinks == 1 && length && length < std::size(finalPath) &&
      EqualPath(finalPath, LR"(\\?\)" + path) && OwnedBy(file, owner) && FileIdentity(file, identity);
}

// Refuse any allow ACE other than the admitted user and SYSTEM. A missing,
// inherited, unprotected or unfamiliar ACL cannot authorize a snapshot.
bool PrivateSnapshotAcl(HANDLE file, PSID owner) {
  PACL acl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                      &acl, nullptr, &descriptor) != ERROR_SUCCESS || !descriptor || !acl) {
    if (descriptor) LocalFree(descriptor);
    return false;
  }
  SECURITY_DESCRIPTOR_CONTROL control{}; DWORD revision = 0;
  alignas(SID) BYTE systemStorage[SECURITY_MAX_SID_SIZE]{}; DWORD systemSize = sizeof(systemStorage);
  bool ok = GetSecurityDescriptorControl(descriptor, &control, &revision) &&
      (control & SE_DACL_PROTECTED) && CreateWellKnownSid(WinLocalSystemSid, nullptr, systemStorage, &systemSize);
  for (DWORD i = 0; ok && i < acl->AceCount; ++i) {
    void* raw = nullptr;
    if (!GetAce(acl, i, &raw) || !raw) { ok = false; break; }
    auto* header = static_cast<ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || (header->AceFlags & INHERITED_ACE) ||
        header->AceSize < offsetof(ACCESS_ALLOWED_ACE, SidStart) + 8) { ok = false; break; }
    auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    PSID sid = &ace->SidStart;
    const auto sidBytes = header->AceSize - offsetof(ACCESS_ALLOWED_ACE, SidStart);
    const auto* sidValue = static_cast<const SID*>(sid);
    if (8u + 4u * sidValue->SubAuthorityCount > sidBytes || !IsValidSid(sid) ||
        (!EqualSid(sid, owner) && !EqualSid(sid, systemStorage))) ok = false;
  }
  LocalFree(descriptor);
  return ok;
}

bool CommitReceipt(const std::wstring& scopePath, const LaunchReceiptV1& receipt, PSID owner) {
  const auto path = scopePath + L"\\launch.receipt";
  const auto file = WriteReceiptFile(path, &receipt, sizeof(receipt));
  FILE_ID_INFO identity{};
  if (!file || !VerifyOwnedFile(file.get(), path, owner, identity)) {
    FixtureDiagnostic("receipt identity", GetLastError());
    return false;
  }
  // A separate commit file avoids renaming through the non-delete-shared
  // directory pins. Publish only after the receipt has flushed.
  return static_cast<bool>(WriteReceiptFile(scopePath + L"\\launch.commit", &identity, sizeof(identity)));
}

Handle ReadReceiptFile(const std::wstring& path, PSID owner, void* value, DWORD size,
                       FILE_ID_INFO& identity) {
  const HANDLE raw = CreateFileW(path.c_str(), GENERIC_READ | READ_CONTROL, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (raw == INVALID_HANDLE_VALUE) return {};
  Handle file(raw);
  LARGE_INTEGER fileSize{};
  DWORD read = 0;
  if (!VerifyOwnedFile(raw, path, owner, identity) ||
      !GetFileSizeEx(raw, &fileSize) || fileSize.QuadPart != size ||
      !ReadFile(raw, value, size, &read, nullptr) || read != size) return {};
  return file;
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
  return created && PinDirectory(path, pins, true);
}

}  // namespace

struct StatusRegistryAnchor::State {
  std::vector<Handle> pins;
  Handle lock;
  FILE_ID_INFO lockIdentity{};
  std::wstring path;
  PSID userSid = nullptr;
  bool publicationAttempted = false;
  ~State() { if (userSid) LocalFree(userSid); }
};
StatusRegistryAnchor::StatusRegistryAnchor(std::unique_ptr<State> state) : state_(std::move(state)) {}
StatusRegistryAnchor::~StatusRegistryAnchor() = default;

std::unique_ptr<StatusRegistryAnchor> OpenStatusRegistryAnchor() {
  const Handle token = OpenInteractiveToken();
  if (!token) return {};
  auto state = std::make_unique<StatusRegistryAnchor::State>();
  state->userSid = CopyUserSid(token.get());
  if (!state->userSid) return {};
  const auto user = SidString(state->userSid);
  if (user.empty()) return {};
  PWSTR folder = nullptr;
  const auto result = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, token.get(), &folder);
  if (FAILED(result) || !folder || !*folder) { CoTaskMemFree(folder); return {}; }
  const std::wstring local(folder);
  CoTaskMemFree(folder);
  if (!PinLocalAppData(local, state->pins)) return {};
  state->path = local + L"\\MuskegHubStatusRegistry";
  if (state->path.size() + 24 >= MAX_PATH) return {};
  const auto acl = L"O:" + user + L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + user + L")";
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(acl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) return {};
  SECURITY_ATTRIBUTES attrs{sizeof(attrs), descriptor, FALSE};
  const BOOL created = CreateDirectoryW(state->path.c_str(), &attrs);
  const DWORD error = created ? ERROR_SUCCESS : GetLastError();
  if (!created && error != ERROR_ALREADY_EXISTS) { LocalFree(descriptor); return {}; }
  if (!PinDirectory(state->path, state->pins, true) || !OwnedBy(state->pins.back().get(), state->userSid) ||
      !PrivateSnapshotAcl(state->pins.back().get(), state->userSid)) { LocalFree(descriptor); return {}; }
  const auto lockPath = state->path + L"\\registry.lock";
  HANDLE raw = CreateFileW(lockPath.c_str(), GENERIC_READ | READ_CONTROL, 0, &attrs,
                           OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  LocalFree(descriptor);
  if (raw == INVALID_HANDLE_VALUE) return {};
  state->lock.reset(raw);
  if (!SetHandleInformation(raw, HANDLE_FLAG_INHERIT, 0) ||
      !VerifyOwnedFile(raw, lockPath, state->userSid, state->lockIdentity) ||
      !PrivateSnapshotAcl(raw, state->userSid)) return {};
  return std::unique_ptr<StatusRegistryAnchor>(new StatusRegistryAnchor(std::move(state)));
}

bool StatusRegistryAnchor::readSnapshot(std::vector<unsigned char>& bytes) const {
  bytes.clear();
  if (!state_ || state_->publicationAttempted || !state_->lock || !state_->userSid || state_->pins.empty()) return false;
  if (GetFileAttributesW((state_->path + L"\\status.pending").c_str()) != INVALID_FILE_ATTRIBUTES ||
      GetLastError() != ERROR_FILE_NOT_FOUND) return false;
  const Handle token = OpenInteractiveToken();
  alignas(TOKEN_USER) BYTE tokenStorage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  TOKEN_USER* user = nullptr;
  if (!token || !QueryTokenUser(token.get(), user, tokenStorage, sizeof(tokenStorage)) ||
      !EqualSid(user->User.Sid, state_->userSid) || !OwnedBy(state_->pins.back().get(), state_->userSid) ||
      !PrivateSnapshotAcl(state_->pins.back().get(), state_->userSid)) return false;
  FILE_ID_INFO lockId{};
  if (!VerifyOwnedFile(state_->lock.get(), state_->path + L"\\registry.lock", state_->userSid, lockId) ||
      !SameId(lockId, state_->lockIdentity) || !PrivateSnapshotAcl(state_->lock.get(), state_->userSid)) return false;
  const auto path = state_->path + L"\\status.registry";
  HANDLE raw = CreateFileW(path.c_str(), GENERIC_READ | READ_CONTROL, FILE_SHARE_READ, nullptr,
                           OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (raw == INVALID_HANDLE_VALUE) return false;
  Handle file(raw);
  FILE_ID_INFO identity{}; LARGE_INTEGER size{};
  if (!VerifyOwnedFile(raw, path, state_->userSid, identity) || !PrivateSnapshotAcl(raw, state_->userSid) ||
      !GetFileSizeEx(raw, &size) || !admissibleStatusSnapshotSize(size.QuadPart)) return false;
  std::vector<unsigned char> data(static_cast<size_t>(size.QuadPart)); DWORD read = 0;
  if (!ReadFile(raw, data.data(), static_cast<DWORD>(data.size()), &read, nullptr) || read != data.size()) return false;
  FILE_ID_INFO after{}; LARGE_INTEGER afterSize{};
  if (!VerifyOwnedFile(raw, path, state_->userSid, after) || !SameId(identity, after) ||
      !GetFileSizeEx(raw, &afterSize) || afterSize.QuadPart != size.QuadPart) return false;
  bytes = std::move(data);
  return true;
}

StatusPublication StatusRegistryAnchor::attemptSnapshotReplacement(const std::vector<unsigned char>& expected,
    const std::vector<unsigned char>& replacement) {
  if (!state_ || state_->publicationAttempted || !admissibleStatusSnapshotSize(static_cast<std::int64_t>(expected.size())) ||
      !admissibleStatusSnapshotSize(static_cast<std::int64_t>(replacement.size()))) return StatusPublication::Rejected;
  std::vector<unsigned char> current;
  if (!readSnapshot(current) || current != expected) return StatusPublication::Rejected;
  const auto user = SidString(state_->userSid);
  if (user.empty()) return StatusPublication::Rejected;
  const auto sddl = L"O:" + user + L"D:P(A;;FA;;;SY)(A;;FA;;;" + user + L")";
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
    return StatusPublication::Rejected;
  SECURITY_ATTRIBUTES attrs{sizeof(attrs), descriptor, FALSE};
  const auto pendingPath = state_->path + L"\\status.pending";
  const auto targetPath = state_->path + L"\\status.registry";
  // From the first prepare attempt onward, this object cannot authorize reads
  // or a retry. A stale pending file is never overwritten or removed.
  state_->publicationAttempted = true;
  HANDLE raw = CreateFileW(pendingPath.c_str(), GENERIC_READ | GENERIC_WRITE | READ_CONTROL | DELETE, FILE_SHARE_READ, &attrs,
      CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_WRITE_THROUGH, nullptr);
  LocalFree(descriptor);
  if (raw == INVALID_HANDLE_VALUE) return StatusPublication::Uncertain;
  Handle pending(raw);
  FILE_ID_INFO identity{}; DWORD written = 0;
  if (!VerifyOwnedFile(raw, pendingPath, state_->userSid, identity) || !PrivateSnapshotAcl(raw, state_->userSid) ||
      !WriteFile(raw, replacement.data(), static_cast<DWORD>(replacement.size()), &written, nullptr) ||
      written != replacement.size() || !FlushFileBuffers(raw)) return StatusPublication::Uncertain;
  FILE_ID_INFO after{}; LARGE_INTEGER size{};
  if (!VerifyOwnedFile(raw, pendingPath, state_->userSid, after) || !SameId(identity, after) ||
      !PrivateSnapshotAcl(raw, state_->userSid) || !GetFileSizeEx(raw, &size) ||
      size.QuadPart != static_cast<LONGLONG>(replacement.size())) return StatusPublication::Uncertain;
  FILE_ID_INFO lockId{};
  if (!state_->lock || !VerifyOwnedFile(state_->lock.get(), state_->path + L"\\registry.lock", state_->userSid, lockId) ||
      !SameId(lockId, state_->lockIdentity) || !PrivateSnapshotAcl(state_->lock.get(), state_->userSid))
    return StatusPublication::Uncertain;
  // The source is the still-held verified file; the relative target resolves
  // under the pinned directory, not a separately supplied path.
  constexpr wchar_t targetName[] = L"status.registry";
  alignas(FILE_RENAME_INFO) BYTE renameStorage[offsetof(FILE_RENAME_INFO, FileName) + sizeof(targetName) - sizeof(wchar_t)]{};
  auto* rename = reinterpret_cast<FILE_RENAME_INFO*>(renameStorage);
  rename->ReplaceIfExists = TRUE;
  rename->RootDirectory = state_->pins.back().get();
  rename->FileNameLength = sizeof(targetName) - sizeof(wchar_t);
  std::memcpy(rename->FileName, targetName, rename->FileNameLength);
  if (!SetFileInformationByHandle(raw, FileRenameInfo, rename, static_cast<DWORD>(sizeof(renameStorage))))
    return StatusPublication::Uncertain;
  FILE_ID_INFO renamed{};
  if (!VerifyOwnedFile(raw, targetPath, state_->userSid, renamed) || !SameId(identity, renamed) ||
      !PrivateSnapshotAcl(raw, state_->userSid)) return StatusPublication::Uncertain;
  HANDLE targetRaw = CreateFileW(targetPath.c_str(), GENERIC_READ | READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (targetRaw == INVALID_HANDLE_VALUE) return StatusPublication::Uncertain;
  Handle target(targetRaw);
  FILE_ID_INFO published{}; LARGE_INTEGER publishedSize{}; DWORD verified = 0;
  std::vector<unsigned char> actual(replacement.size());
  if (!VerifyOwnedFile(targetRaw, targetPath, state_->userSid, published) || !SameId(identity, published) ||
      !PrivateSnapshotAcl(targetRaw, state_->userSid) || !GetFileSizeEx(targetRaw, &publishedSize) ||
      publishedSize.QuadPart != static_cast<LONGLONG>(replacement.size()) ||
      !ReadFile(targetRaw, actual.data(), static_cast<DWORD>(actual.size()), &verified, nullptr) ||
      verified != actual.size() || actual != replacement) return StatusPublication::Uncertain;
  if (!CloseHandle(target.get())) return StatusPublication::Uncertain;
  target.release();
  if (!CloseHandle(pending.get())) return StatusPublication::Uncertain;
  pending.release();
  return StatusPublication::RenameReturnedAndVerified;
}

struct PreparedScope::State {
  std::vector<Handle> pins;
  Handle lease;
  std::wstring moniker;
  std::wstring workspace;
  std::wstring providerProfile;
  std::wstring callerLocalAppData;
  std::wstring workspaceId;
  std::wstring launchId;
  std::wstring scopePath;
  FILE_ID_INFO leaseIdentity{};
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
const std::wstring& PreparedScope::workspaceId() const { return state_->workspaceId; }
const std::wstring& PreparedScope::launchId() const { return state_->launchId; }
PSID PreparedScope::packageSid() const { return state_->sid; }
PSID PreparedScope::userSid() const { return state_->userSid; }

bool PreparedScope::readPrivateStatusSnapshot(std::vector<unsigned char>& bytes) const {
  bytes.clear();
  if (!state_->lease || !state_->userSid || state_->scopePath.empty()) return false;
  const Handle token = OpenInteractiveToken();
  alignas(TOKEN_USER) BYTE tokenStorage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  TOKEN_USER* user = nullptr;
  if (!token || !QueryTokenUser(token.get(), user, tokenStorage, sizeof(tokenStorage)) ||
      !EqualSid(user->User.Sid, state_->userSid)) return false;
  FILE_ID_INFO leaseId{};
  if (!VerifyOwnedFile(state_->lease.get(), state_->scopePath + L"\\lease", state_->userSid, leaseId) ||
      !SameId(leaseId, state_->leaseIdentity)) return false;
  const auto path = state_->scopePath + L"\\status.registry";
  HANDLE raw = CreateFileW(path.c_str(), GENERIC_READ | READ_CONTROL, FILE_SHARE_READ, nullptr,
                           OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (raw == INVALID_HANDLE_VALUE) return false;
  Handle file(raw);
  FILE_ID_INFO identity{}; LARGE_INTEGER size{};
  if (!VerifyOwnedFile(raw, path, state_->userSid, identity) || !PrivateSnapshotAcl(raw, state_->userSid) ||
      !GetFileSizeEx(raw, &size) || !admissibleStatusSnapshotSize(size.QuadPart)) return false;
  std::vector<unsigned char> data(static_cast<size_t>(size.QuadPart)); DWORD read = 0;
  if (!ReadFile(raw, data.data(), static_cast<DWORD>(data.size()), &read, nullptr) || read != data.size()) return false;
  FILE_ID_INFO after{}; LARGE_INTEGER afterSize{};
  if (!VerifyOwnedFile(raw, path, state_->userSid, after) || !SameId(identity, after) ||
      !GetFileSizeEx(raw, &afterSize) || afterSize.QuadPart != size.QuadPart) return false;
  bytes = std::move(data);
  return true;
}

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

std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring& workspaceId, const std::wstring& id) {
  if (!ValidWorkspaceId(workspaceId) || !ValidId(id)) return {};
  const Handle token = OpenInteractiveToken();
  if (!token) return {};
  auto scope = std::unique_ptr<PreparedScope>(new PreparedScope(
      std::make_unique<PreparedScope::State>()));
  auto& state = *scope->state_;
  state.workspaceId = workspaceId;
  state.launchId = id;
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
  state.scopePath = scopePath;
  const auto ownerAcl = L"O:" + user + L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + user + L")";
  if (!CreatePinnedDirectory(scopePath, ownerAcl, state.pins)) return {};
  FILE_ID_INFO directoryId{};
  FILE_ID_INFO leaseId{};
  if (!OwnedBy(state.pins.back().get(), state.userSid) ||
      !FileIdentity(state.pins.back().get(), directoryId)) return {};
  const auto leasePath = scopePath + L"\\lease";
  HANDLE lease = CreateFileW(leasePath.c_str(), GENERIC_READ | READ_CONTROL,
      0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (lease == INVALID_HANDLE_VALUE) return {};
  state.lease.reset(lease);
  if (!SetHandleInformation(lease, HANDLE_FLAG_INHERIT, 0) ||
      !VerifyOwnedFile(lease, leasePath, state.userSid, leaseId)) {
    FixtureDiagnostic("lease identity", GetLastError());
    return {};
  }
  state.leaseIdentity = leaseId;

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
  if (!CommitReceipt(scopePath, ExpectedReceipt(workspaceId, id, user, directoryId, leaseId), state.userSid))
    return {};
  return scope;
}

ReservationStatus InspectPreparedScope(const std::wstring& workspaceId, const std::wstring& id) {
  if (!ValidWorkspaceId(workspaceId) || !ValidId(id)) return ReservationStatus::Unknown;
  const Handle token = OpenInteractiveToken();
  if (!token) return ReservationStatus::Unknown;
  PSID rawSid = CopyUserSid(token.get());
  if (!rawSid) return ReservationStatus::Unknown;
  const std::unique_ptr<void, decltype(&LocalFree)> sid(rawSid, &LocalFree);
  const auto owner = SidString(rawSid);
  if (owner.empty()) return ReservationStatus::Unknown;
  PWSTR folder = nullptr;
  const auto result = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, token.get(), &folder);
  if (FAILED(result) || !folder || !*folder) {
    CoTaskMemFree(folder);
    return ReservationStatus::Unknown;
  }
  const std::wstring local(folder);
  CoTaskMemFree(folder);
  std::vector<Handle> pins;
  const auto path = local + L"\\MuskegHubNativeScope-" + id;
  const auto receiptPath = path + L"\\launch.receipt";
  FILE_ID_INFO directoryId{};
  if (!PinLocalAppData(local, pins) || !PinDirectory(path, pins, true) ||
      !OwnedBy(pins.back().get(), rawSid) || !FileIdentity(pins.back().get(), directoryId))
    return ReservationStatus::Unknown;
  FILE_ID_INFO receiptId{};
  LaunchReceiptV1 disk{};
  const auto receiptFile = ReadReceiptFile(receiptPath, rawSid, &disk, sizeof(disk), receiptId);
  if (!receiptFile) return ReservationStatus::Unknown;
  FILE_ID_INFO commitId{};
  FILE_ID_INFO committedReceiptId{};
  const auto commitFile = ReadReceiptFile(path + L"\\launch.commit", rawSid,
      &committedReceiptId, sizeof(committedReceiptId), commitId);
  if (!commitFile || !SameId(receiptId, committedReceiptId))
    return ReservationStatus::Unknown;
  const auto leasePath = path + L"\\lease";
  // Zero data access permits identity inspection while the broker holds the
  // exclusive lease. Denying delete sharing pins this exact directory entry.
  HANDLE raw = CreateFileW(leasePath.c_str(), READ_CONTROL, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  // READ_CONTROL is outside share checks, but failure is always ambiguous.
  if (raw == INVALID_HANDLE_VALUE) return ReservationStatus::Unknown;
  Handle pin(raw);
  FILE_ID_INFO leaseId{};
  if (!VerifyOwnedFile(raw, leasePath, rawSid, leaseId)) return ReservationStatus::Unknown;
  const auto expected = ExpectedReceipt(workspaceId, id, owner, directoryId, leaseId);
  if (std::memcmp(&disk, &expected, sizeof(disk)) != 0) return ReservationStatus::Unknown;
  HANDLE probe = CreateFileW(leasePath.c_str(), GENERIC_READ | READ_CONTROL, 0, nullptr,
      OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (probe == INVALID_HANDLE_VALUE) {
    return GetLastError() == ERROR_SHARING_VIOLATION ? ReservationStatus::Active : ReservationStatus::Unknown;
  }
  Handle acquired(probe);
  FILE_ID_INFO acquiredId{};
  if (!VerifyOwnedFile(probe, leasePath, rawSid, acquiredId) || !SameId(acquiredId, leaseId))
    return ReservationStatus::Unknown;
  return ReservationStatus::Quarantined;
}

ReservationStatus InspectStatusRecoveryRecord(Vendor provider, const std::wstring& workspaceId,
                                              const std::wstring& profileId, const std::wstring& launchId) {
  if (!descriptorFor(provider) || profileId.empty() || profileId.size() > 512 ||
      std::any_of(profileId.begin(), profileId.end(), [](wchar_t c) { return c < 0x20 || c == 0x7f; }))
    return ReservationStatus::Unknown;
  return InspectPreparedScope(workspaceId, launchId);
}

}  // namespace muskeg::windows
