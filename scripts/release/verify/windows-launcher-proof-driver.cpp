// Hosted proof target only. This executable is never a packaged launcher.
#define WIN32_LEAN_AND_MEAN
#include "launcher-core.h"
#include "scope-admission.h"
#include <objbase.h>
#include <sddl.h>
#include <userenv.h>
#include <algorithm>
#include <cstdio>
#include <cwctype>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <string_view>

using namespace muskeg::windows;

namespace {
std::string utf8(const std::wstring& value) {
  if (value.empty()) return {};
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
      static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (size <= 0) return {};
  std::string result(static_cast<size_t>(size), '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
      static_cast<int>(value.size()), result.data(), size, nullptr, nullptr) != size) return {};
  return result;
}

std::wstring fromUtf8(const std::string& value) {
  if (value.empty()) return {};
  const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
      static_cast<int>(value.size()), nullptr, 0);
  if (size <= 0) return {};
  std::wstring result(static_cast<size_t>(size), L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
      static_cast<int>(value.size()), result.data(), size) != size) return {};
  return result;
}

std::string encodeIdentity(const FILE_ID_INFO& identity) {
  static_assert(sizeof(FILE_ID_INFO) == 24, "Fixture receipt expects 48 hex digits");
  const auto* bytes = reinterpret_cast<const unsigned char*>(&identity);
  constexpr char hex[] = "0123456789abcdef";
  std::string result;
  for (size_t i = 0; i < sizeof(identity); ++i) {
    result.push_back(hex[bytes[i] >> 4]);
    result.push_back(hex[bytes[i] & 15]);
  }
  return result;
}

bool decodeIdentity(const std::string& hex, FILE_ID_INFO& identity) {
  if (hex.size() != sizeof(identity) * 2) return false;
  constexpr std::string_view digits = "0123456789abcdef";
  auto* bytes = reinterpret_cast<unsigned char*>(&identity);
  for (size_t i = 0; i < sizeof(identity); ++i) {
    const auto high = digits.find(hex[2 * i]);
    const auto low = digits.find(hex[2 * i + 1]);
    if (high == digits.npos || low == digits.npos) return false;
    bytes[i] = static_cast<unsigned char>((high << 4) | low);
  }
  return true;
}
}  // namespace

namespace {
bool publishReceipt(const ReservationReceipt& receipt) {
  ScopeReceiptTestRecord record{};
  if (!ScopeReceiptTestAccess::Export(receipt, record)) return false;
  const auto id = utf8(record.id);
  const auto owner = utf8(record.owner);
  if (id.empty() || owner.empty()) return false;
  std::printf("%s\n%s\n%s\n%s\n", id.c_str(), owner.c_str(),
      encodeIdentity(record.directory).c_str(), encodeIdentity(record.lease).c_str());
  return std::fflush(stdout) == 0;
}

bool loadReceipt(const wchar_t* path, ScopeReceiptTestRecord& record) {
  std::ifstream file{std::filesystem::path(path)};
  std::string id, owner, directory, lease, extra;
  if (!std::getline(file, id) || !std::getline(file, owner) || !std::getline(file, directory) ||
      !std::getline(file, lease) || std::getline(file, extra)) return false;
  const auto wideId = fromUtf8(id);
  const auto wideOwner = fromUtf8(owner);
  if (wideId.size() != 32 || wideOwner.empty() || wideOwner.size() >= std::size(record.owner)) return false;
  std::copy(wideId.begin(), wideId.end(), record.id);
  std::copy(wideOwner.begin(), wideOwner.end(), record.owner);
  return decodeIdentity(directory, record.directory) && decodeIdentity(lease, record.lease);
}

bool rejectsInvalid(const ScopeReceiptTestRecord& abandoned, const ScopeReceiptTestRecord& active) {
  const auto refuses = [](const ScopeReceiptTestRecord& record) {
    ReservationReceipt receipt;
    return ScopeReceiptTestAccess::Import(record, receipt) &&
        InspectPreparedScope(receipt) == ReservationStatus::Unknown;
  };
  auto badPath = abandoned;
  badPath.id[0] = L'.';
  badPath.id[1] = L'.';
  badPath.id[2] = L'\\';
  ReservationReceipt invalid;
  if (ScopeReceiptTestAccess::Import(badPath, invalid) ||
      InspectPreparedScope(invalid) != ReservationStatus::Unknown) return false;
  auto wrongOwner = abandoned;
  std::fill(std::begin(wrongOwner.owner), std::end(wrongOwner.owner), L'\0');
  constexpr std::wstring_view systemSid = L"S-1-5-18";
  std::copy(systemSid.begin(), systemSid.end(), wrongOwner.owner);
  auto wrongDirectory = abandoned;
  wrongDirectory.directory = active.directory;
  auto wrongScope = abandoned;
  std::copy(std::begin(active.id), std::end(active.id), wrongScope.id);
  auto staleLease = active;
  staleLease.lease = abandoned.lease;
  return refuses(wrongOwner) && refuses(wrongDirectory) && refuses(wrongScope) &&
      refuses(staleLease) && !AdmitPreparedScope(abandoned.id);
}

int checkCrash(const wchar_t* abandonedPath, const wchar_t* activePath) {
  ScopeReceiptTestRecord abandonedRecord{}, activeRecord{};
  ReservationReceipt abandoned, active;
  if (!loadReceipt(abandonedPath, abandonedRecord) || !loadReceipt(activePath, activeRecord) ||
      !ScopeReceiptTestAccess::Import(abandonedRecord, abandoned) ||
      !ScopeReceiptTestAccess::Import(activeRecord, active)) return 30;
  const auto abandonedStatus = InspectPreparedScope(abandoned);
  const auto activeStatus = InspectPreparedScope(active);
  if (abandonedStatus != ReservationStatus::Quarantined || activeStatus != ReservationStatus::Active) {
    std::fprintf(stderr, "Restarted checker observed reservation status abandoned=%d active=%d\n",
        static_cast<int>(abandonedStatus), static_cast<int>(activeStatus));
    return 31;
  }
  std::puts("PASS exact abandoned reservation quarantined");
  std::puts("PASS concurrent exact reservation active");
  if (!rejectsInvalid(abandonedRecord, activeRecord)) return 32;
  if (InspectPreparedScope(abandoned) != ReservationStatus::Quarantined ||
      InspectPreparedScope(active) != ReservationStatus::Active) return 33;
  std::puts("PASS invalid identity/path and stale reservation refused");
  return 0;
}

std::wstring freshId() {
  GUID id{};
  wchar_t text[40]{};
  if (FAILED(CoCreateGuid(&id)) || !StringFromGUID2(id, text, 40)) return {};
  std::wstring result;
  for (auto ch : text) {
    if (std::iswxdigit(ch)) result.push_back(static_cast<wchar_t>(std::towlower(ch)));
  }
  return result;
}

std::wstring directory() {
  wchar_t image[MAX_PATH]{};
  const DWORD size = GetModuleFileNameW(nullptr, image, MAX_PATH);
  if (!size || size >= MAX_PATH) return {};
  std::wstring path(image, size);
  return path.substr(0, path.find_last_of(L'\\'));
}

std::wstring appContainerFolder(PSID package) {
  PWSTR sid = nullptr;
  if (!ConvertSidToStringSidW(package, &sid)) return {};
  PWSTR path = nullptr;
  const HRESULT result = GetAppContainerFolderPath(sid, &path);
  LocalFree(sid);
  const std::wstring folder = SUCCEEDED(result) && path ? path : L"";
  CoTaskMemFree(path);
  if (folder.empty()) std::fprintf(stderr, "AppContainer folder lookup HRESULT %08lx\n", static_cast<unsigned long>(result));
  return folder;
}

bool marker(const std::wstring& path) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  CloseHandle(file);
  return true;
}

bool sendPath(HANDLE pipe, const std::wstring& path) {
  DWORD bytes = 0;
  const auto size = static_cast<DWORD>((path.size() + 1) * sizeof(wchar_t));
  return WriteFile(pipe, path.c_str(), size, &bytes, nullptr) && bytes == size;
}

bool relayFixtureReadiness(LaunchedProcess& process) {
  const ULONGLONG deadline = GetTickCount64() + 20000;
  unsigned lines = 0;
  DWORD totalBytes = 0;
  while (GetTickCount64() < deadline && process.running()) {
    DWORD available = 0;
    if (!PeekNamedPipe(process.output(), nullptr, 0, nullptr, &available, nullptr)) return false;
    if (!available) {
      Sleep(10);
      continue;
    }
    char buffer[256]{};
    const DWORD requested = available < sizeof(buffer) ? available : static_cast<DWORD>(sizeof(buffer));
    DWORD received = 0;
    if (!ReadFile(process.output(), buffer, requested, &received, nullptr)) return false;
    totalBytes += received;
    for (DWORD i = 0; i < received; ++i) {
      if (buffer[i] == '\r') continue;
      std::putchar(buffer[i]);
      if (buffer[i] == '\n') ++lines;
    }
    std::fflush(stdout);
    if (lines == 3) return true;
  }
  std::fprintf(stderr, "Readiness relay ended after %lu bytes and %u lines\n", totalBytes, lines);
  return false;
}

bool pinsWritableCopy(const std::wstring& fixture) {
  wchar_t temp[MAX_PATH]{};
  const DWORD length = GetEnvironmentVariableW(L"LAUNCHER_PROOF_WRITABLE_DIRECTORY", temp, MAX_PATH);
  const auto id = freshId();
  if (!length || length >= MAX_PATH || id.empty()) return false;
  const std::wstring copy = std::wstring(temp) + L"\\proof-" + id + L".exe";
  const std::wstring moved = copy + L".moved";
  if (!CopyFileW(fixture.c_str(), copy.c_str(), TRUE)) {
    std::fprintf(stderr, "Writable-copy creation error %lu\n", GetLastError());
    return false;
  }
  bool protectedImage = false;
  {
    auto admitted = AdmitImage(Vendor::Antigravity, copy);
    if (admitted) {
      HANDLE writable = CreateFileW(copy.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
          nullptr, OPEN_EXISTING, 0, nullptr);
      const DWORD writeError = writable == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
      if (writable != INVALID_HANDLE_VALUE) CloseHandle(writable);
      const DWORD renameError = MoveFileExW(copy.c_str(), moved.c_str(), 0) ? ERROR_SUCCESS : GetLastError();
      protectedImage = writeError == ERROR_SHARING_VIOLATION &&
          (renameError == ERROR_SHARING_VIOLATION || renameError == ERROR_ACCESS_DENIED);
      if (!protectedImage) std::fprintf(stderr, "Writable-copy write and rename results %lu %lu\n", writeError, renameError);
    } else {
      std::fputs("Writable-copy admission refused\n", stderr);
    }
  }
  if (protectedImage && !MoveFileExW(copy.c_str(), moved.c_str(), 0)) {
    std::fprintf(stderr, "Writable-copy rename after release error %lu\n", GetLastError());
    protectedImage = false;
  }
  DeleteFileW(copy.c_str());
  DeleteFileW(moved.c_str());
  return protectedImage;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 4 && std::wstring_view(argv[1]) == L"--check-crash") return checkCrash(argv[2], argv[3]);
  const auto root = directory();
  if (root.empty() || argc > 2) return 10;
  const std::wstring mode = argc == 2 ? argv[1] : L"";
  const auto fixture = root + L"\\proof-fixture.exe";
  if (mode == L"--image-refusals") {
    if (AdmitImage(Vendor::Antigravity, root + L"\\proof-fixture-altered.exe")) return 11;
    if (!AdmitImage(Vendor::Antigravity, fixture)) return 12;
    std::puts("PASS exact unsigned fixture admitted, equal-length digest refusal");
    if (!pinsWritableCopy(fixture)) return 14;
    std::puts("PASS writable copy refused mutation and replacement while admitted, then released");
    return 0;
  }
  if (!mode.empty() && mode != L"--expect-refusal" && mode != L"--leader-only" && mode != L"--tree" && mode != L"--crash") return 13;

  auto image = AdmitImage(Vendor::Antigravity, fixture);
  if (!image) return 20;
  const auto id = freshId();
  auto selected = AdmitPreparedScope(id);
  auto other = AdmitPreparedScope(freshId());
  if (!selected || !other) return 21;
  const auto sibling = selected->workspace() + L"\\..\\protected.txt";
  const auto otherProfile = other->providerProfile() + L"\\protected.txt";
  const auto receipt = selected->reservation();
  const auto workspace = selected->workspace();
  const auto expectedProfile = selected->providerProfile();
  const auto expectedContainer = appContainerFolder(selected->packageSid());
  if (expectedContainer.empty()) return 28;
  const auto entryMarker = selected->workspace() + L"\\fixture-entered.txt";
  if (!marker(sibling) || !marker(otherProfile)) return 22;
  LaunchStatus status = LaunchStatus::InvalidInput;
  const bool single = mode != L"--tree";
  auto process = LaunchPrepared(std::move(image), std::move(selected), status,
      single ? ProcessPolicy::SingleProcess : ProcessPolicy::UnrestrictedTree);
  if (mode == L"--expect-refusal") {
    const bool cleaned = other->deleteProfileAfterDrain();
    const bool neverEntered = GetFileAttributesW(entryMarker.c_str()) == INVALID_FILE_ATTRIBUTES &&
        GetLastError() == ERROR_FILE_NOT_FOUND;
    if (process || status != LaunchStatus::LpacProofUnavailableCleanupComplete || !cleaned || !neverEntered) {
      std::fprintf(stderr, "Launcher refusal status %d\n", static_cast<int>(status));
      return 26;
    }
    std::puts("PASS suspended launcher refused resume pending effective LPAC proof and cleaned the profiles");
    return 0;
  }
  if (status != LaunchStatus::Started || !process) {
    std::fprintf(stderr, "Expected successful launch, launcher status %d\n", static_cast<int>(status));
    other->deleteProfileAfterDrain();
    return 27;
  }
  std::puts("LAUNCHED");
  std::fflush(stdout);
  const std::wstring inputs[] = {sibling, otherProfile, expectedProfile, expectedContainer,
      (mode == L"--leader-only" || mode == L"--crash") ? L"leader" : L"descendant"};
  size_t sent = 0, bytesSent = 0;
  for (const auto& input : inputs) {
    if (!sendPath(process->input(), input)) break;
    ++sent;
    bytesSent += (input.size() + 1) * sizeof(wchar_t);
  }
  if (sent != sizeof(inputs) / sizeof(inputs[0]) || !relayFixtureReadiness(*process)) {
    std::fprintf(stderr, "Fixture inputs: %zu complete messages, %zu bytes\n", sent, bytesSent);
    DWORD available = 0;
    if (PeekNamedPipe(process->error(), nullptr, 0, nullptr, &available, nullptr) && available) {
      char buffer[2048]{};
      DWORD received = 0;
      const DWORD requested = available < sizeof(buffer) ? available : static_cast<DWORD>(sizeof(buffer));
      if (ReadFile(process->error(), buffer, requested, &received, nullptr)) {
        std::fwrite(buffer, 1, received, stderr);
      }
    }
    std::fprintf(stderr, "Fixture readiness failed, running=%d\n", process->running());
    other->deleteProfileAfterDrain();
    return 24;
  }
  if (mode == L"--crash") {
    for (const auto& field : {expectedContainer, expectedProfile, workspace, other->providerProfile()}) {
      const auto text = utf8(field);
      if (text.empty()) return 29;
      std::puts(text.c_str());
    }
    if (!publishReceipt(receipt)) return 29;
  }
  char line[32]{};
  const bool eof = std::fgets(line, sizeof(line), stdin) == nullptr && std::feof(stdin);
  const bool cancel = std::string(line) == "CANCEL\n";
  const bool deleted = process->cancelAndDrain(10000);
  const bool cleaned = other->deleteProfileAfterDrain();
  const DWORD attributes = GetFileAttributesW(expectedContainer.c_str());
  const DWORD folderError = attributes == INVALID_FILE_ATTRIBUTES ? GetLastError() : ERROR_SUCCESS;
  const bool folderRemoved = folderError == ERROR_FILE_NOT_FOUND || folderError == ERROR_PATH_NOT_FOUND;
  if (!(eof || cancel) || deleted != single || folderRemoved != single || process->running() || !cleaned) {
    std::fprintf(stderr, "Cleanup: single=%d deleted=%d folderError=%lu running=%d otherDeleted=%d\n",
        single, deleted, folderError, process->running(), cleaned);
    return 25;
  }
  std::puts(single ? (eof ? "EOF-PROFILE-REMOVED" : "CANCEL-PROFILE-REMOVED") : "TREE-PROFILE-QUARANTINED");
  return 0;
}
