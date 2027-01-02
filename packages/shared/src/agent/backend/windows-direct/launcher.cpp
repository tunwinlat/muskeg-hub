#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include "../native/windows/status-job.h"
#include <bcrypt.h>
#include <array>
#include <cstring>
#include <cwchar>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {
using muskeg::windows::ConfigureOwnedJob;
using muskeg::windows::WaitForHeldJobDrain;

struct Handle {
  HANDLE value = nullptr;
  Handle() = default;
  explicit Handle(HANDLE raw) : value(raw == INVALID_HANDLE_VALUE ? nullptr : raw) {}
  ~Handle() { if (value) CloseHandle(value); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  Handle(Handle&& other) noexcept : value(std::exchange(other.value, nullptr)) {}
};

bool eligibleToken() {
  Handle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return false;
  DWORD size = 0, appContainer = 0, session = 0;
  TOKEN_ELEVATION elevation{};
  alignas(TOKEN_MANDATORY_LABEL) BYTE integrity[sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE]{};
  if (!GetTokenInformation(token.value, TokenElevation, &elevation, sizeof(elevation), &size) ||
      elevation.TokenIsElevated ||
      !GetTokenInformation(token.value, TokenSessionId, &session, sizeof(session), &size) || !session ||
      !GetTokenInformation(token.value, TokenIsAppContainer, &appContainer, sizeof(appContainer), &size) ||
      appContainer ||
      !GetTokenInformation(token.value, TokenIntegrityLevel, integrity, sizeof(integrity), &size)) return false;
  const auto sid = reinterpret_cast<const TOKEN_MANDATORY_LABEL*>(integrity)->Label.Sid;
  if (!IsValidSid(sid) || !*GetSidSubAuthorityCount(sid) ||
      *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1) != SECURITY_MANDATORY_MEDIUM_RID) return false;
  alignas(DWORD) BYTE interactive[SECURITY_MAX_SID_SIZE]{};
  DWORD length = sizeof(interactive);
  BOOL member = FALSE;
  return CreateWellKnownSid(WinInteractiveSid, nullptr, interactive, &length) &&
      CheckTokenMembership(nullptr, interactive, &member) && member;
}

bool localPath(std::wstring_view path) {
  if (path.size() < 3 || path.size() > 4096 || path[1] != L':' || path[2] != L'\\' ||
      !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
      path.find_first_of(L"/:*?\"<>|", 2) != std::wstring_view::npos) return false;
  wchar_t drive[] = {path[0], L':', L'\\', 0};
  return GetDriveTypeW(drive) == DRIVE_FIXED;
}

bool ordinaryFile(HANDLE file, bool directory) {
  BY_HANDLE_FILE_INFORMATION info{};
  return file && GetFileType(file) == FILE_TYPE_DISK && GetFileInformationByHandle(file, &info) &&
      !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
      ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) == directory;
}

bool pinParents(std::wstring_view file, std::vector<Handle>& pins) {
  for (size_t index = 3; index < file.size();) {
    const auto separator = file.find(L'\\', index);
    const auto name = file.substr(index, separator == std::wstring_view::npos ? separator : separator - index);
    if (name.empty() || name == L"." || name == L".." || name.back() == L' ' || name.back() == L'.') return false;
    if (separator == std::wstring_view::npos) break;
    const std::wstring dir(file.substr(0, separator));
    Handle pinned(CreateFileW(dir.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
        OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (!ordinaryFile(pinned.value, true)) return false;
    pins.push_back(std::move(pinned));
    index = separator + 1;
  }
  return true;
}

bool hashMatches(HANDLE file, std::wstring_view expected) {
  if (expected.size() != 64 || expected.find_first_not_of(L"0123456789abcdef") != std::wstring_view::npos) return false;
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(file, &size) || size.QuadPart <= 0 || size.QuadPart > (1LL << 31)) return false;
  struct Hash {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE value = nullptr;
    ~Hash() {
      if (value) BCryptDestroyHash(value);
      if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    }
  } hash;
  if (BCryptOpenAlgorithmProvider(&hash.algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0 ||
      BCryptCreateHash(hash.algorithm, &hash.value, nullptr, 0, nullptr, 0, 0) < 0) return false;
  std::array<UCHAR, 64 * 1024> buffer{};
  std::array<UCHAR, 32> digest{};
  for (;;) {
    DWORD count = 0;
    if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &count, nullptr)) return false;
    if (!count) break;
    if (BCryptHashData(hash.value, buffer.data(), count, 0) < 0) return false;
  }
  if (BCryptFinishHash(hash.value, digest.data(), static_cast<ULONG>(digest.size()), 0) < 0) return false;
  constexpr std::wstring_view hex = L"0123456789abcdef";
  for (size_t index = 0; index < digest.size(); ++index) {
    if (expected[2 * index] != hex[digest[index] >> 4] || expected[2 * index + 1] != hex[digest[index] & 15]) return false;
  }
  return true;
}

bool sameImage(HANDLE process, HANDLE expected) {
  wchar_t path[4097]{};
  DWORD size = static_cast<DWORD>(std::size(path));
  if (!QueryFullProcessImageNameW(process, 0, path, &size)) return false;
  const Handle actual(CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  FILE_ID_INFO a{}, b{};
  return ordinaryFile(actual.value, false) &&
      GetFileInformationByHandleEx(actual.value, FileIdInfo, &a, sizeof(a)) &&
      GetFileInformationByHandleEx(expected, FileIdInfo, &b, sizeof(b)) &&
      a.VolumeSerialNumber == b.VolumeSerialNumber &&
      std::memcmp(a.FileId.Identifier, b.FileId.Identifier, sizeof(a.FileId.Identifier)) == 0;
}

bool validCommand(std::wstring_view provider, int count, wchar_t** args) {
  if (provider == L"antigravity") return count == 1 && std::wstring_view(args[0]) == L"acp";
  if (provider == L"muse") return count >= 1 && count <= 2 && std::wstring_view(args[0]) == L"serve" &&
      (count == 1 || std::wstring_view(args[1]) == L"--no-session-log");
  if (provider != L"codex" || count < 3 || count > 31 || count % 2 == 0 ||
      std::wstring_view(args[0]) != L"app-server" || std::wstring_view(args[count - 2]) != L"--listen" ||
      std::wstring_view(args[count - 1]) != L"stdio://") return false;
  for (int i = 1; i < count - 2; i += 2) {
    const std::wstring_view flag(args[i]), name(args[i + 1]);
    if ((flag != L"--enable" && flag != L"--disable") || name.empty() || name.size() > 128 ||
        name.find_first_not_of(L"0123456789abcdefghijklmnopqrstuvwxyz_") != std::wstring_view::npos) return false;
  }
  return true;
}

bool earlierParent(HANDLE parent) {
  FILETIME parentCreated{}, childCreated{}, exit{}, kernel{}, user{};
  return parent && WaitForSingleObject(parent, 0) == WAIT_TIMEOUT &&
      GetProcessTimes(parent, &parentCreated, &exit, &kernel, &user) &&
      GetProcessTimes(GetCurrentProcess(), &childCreated, &exit, &kernel, &user) &&
      CompareFileTime(&parentCreated, &childCreated) <= 0;
}

struct Attributes {
  std::vector<BYTE> bytes;
  LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
  ~Attributes() { if (value) DeleteProcThreadAttributeList(value); }
  bool init() {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 3, 0, &size);
    if (!size) return false;
    bytes.resize(size);
    const auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
    if (!InitializeProcThreadAttributeList(list, 3, 0, &size)) return false;
    value = list;
    return true;
  }
};

int execute(int argc, wchar_t** argv) {
  constexpr int refused = 125;
  if (argc < 7 || std::wstring_view(argv[1]) != L"--run" || !validCommand(argv[3], argc - 6, argv + 6)) return refused;
  wchar_t* end = nullptr;
  const auto pid = wcstoul(argv[2], &end, 10);
  if (!pid || !end || *end || pid == GetCurrentProcessId()) return refused;
  const Handle parent(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
  const std::wstring image(argv[5]);
  if (!earlierParent(parent.value) || !localPath(image) || image.size() < 5 ||
      _wcsicmp(image.c_str() + image.size() - 4, L".exe")) return refused;
  std::vector<Handle> pins;
  if (!pinParents(image, pins)) return refused;
  const Handle admitted(CreateFileW(image.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
  if (!ordinaryFile(admitted.value, false) || !hashMatches(admitted.value, argv[4]) ||
      WaitForSingleObject(parent.value, 0) != WAIT_TIMEOUT) return refused;
  wchar_t systemDirectory[MAX_PATH]{};
  const auto length = GetSystemDirectoryW(systemDirectory, static_cast<UINT>(std::size(systemDirectory)));
  if (!length || length >= std::size(systemDirectory)) return refused;
  const Handle job(CreateJobObjectW(nullptr, nullptr));
  if (!ConfigureOwnedJob(job.value, false)) return refused;
  std::array<Handle, 3> duplicates{};
  HANDLE inherited[3]{};
  const DWORD ids[] = {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
  for (size_t i = 0; i < std::size(ids); ++i) {
    const auto original = GetStdHandle(ids[i]);
    if (GetFileType(original) != FILE_TYPE_PIPE ||
        !DuplicateHandle(GetCurrentProcess(), original, GetCurrentProcess(), &duplicates[i].value,
            0, TRUE, DUPLICATE_SAME_ACCESS)) return refused;
    inherited[i] = duplicates[i].value;
  }
  HANDLE jobs[] = {job.value};
  DWORD64 imageLoad = PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_REMOTE_ALWAYS_ON |
      PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_LOW_LABEL_ALWAYS_ON |
      PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_PREFER_SYSTEM32_ALWAYS_ON;
  Attributes attributes;
  if (!attributes.init() ||
      !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          inherited, sizeof(inherited), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY,
          &imageLoad, sizeof(imageLoad), nullptr, nullptr)) return refused;
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = inherited[0];
  startup.StartupInfo.hStdOutput = inherited[1];
  startup.StartupInfo.hStdError = inherited[2];
  startup.lpAttributeList = attributes.value;
  std::wstring command = L"\"" + image + L"\"";
  for (int i = 6; i < argc; ++i) { command += L' '; command += argv[i]; }
  PROCESS_INFORMATION child{};
  if (!CreateProcessW(image.c_str(), command.data(), nullptr, nullptr, TRUE,
      CREATE_SUSPENDED | DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT, nullptr, systemDirectory,
      &startup.StartupInfo, &child)) return refused;
  const Handle process(child.hProcess), thread(child.hThread);
  for (size_t i = 0; i < std::size(ids); ++i) {
    const auto original = GetStdHandle(ids[i]);
    SetStdHandle(ids[i], nullptr);
    CloseHandle(original);
    CloseHandle(std::exchange(duplicates[i].value, nullptr));
  }
  BOOL member = FALSE;
  if (!IsProcessInJob(process.value, job.value, &member) || !member ||
      !sameImage(process.value, admitted.value) || WaitForSingleObject(parent.value, 0) != WAIT_TIMEOUT ||
      ResumeThread(thread.value) != 1) return refused;  // The owning job closes and kills the suspended child.
  HANDLE waits[] = {parent.value, process.value};
  const auto exited = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
  DWORD code = refused;
  if (exited == WAIT_OBJECT_0 + 1 && !GetExitCodeProcess(process.value, &code)) code = refused;
  if (!TerminateJobObject(job.value, 125) ||
      !WaitForHeldJobDrain(job.value, process.value, GetTickCount64() + 5000)) return refused;
  return static_cast<int>(code);
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (!eligibleToken()) return 125;
  if (argc == 2 && std::wstring_view(argv[1]) == L"--probe") return 0;
  if (argc == 3 && std::wstring_view(argv[1]) == L"--probe-directory") {
    if (!localPath(argv[2])) return 125;
    const auto attributes = GetFileAttributesW(argv[2]);
    return attributes != INVALID_FILE_ATTRIBUTES &&
        (attributes & FILE_ATTRIBUTE_DIRECTORY) && !(attributes & FILE_ATTRIBUTE_REPARSE_POINT) ? 0 : 125;
  }
  try { return execute(argc, argv); } catch (...) { return 125; }
}
