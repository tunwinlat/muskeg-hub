#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include "image-admission.h"
#include <bcrypt.h>
#include <softpub.h>
#include <wincrypt.h>
#include <wintrust.h>
#include <algorithm>
#include <cstring>
#include <vector>

#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "wintrust.lib")
#pragma comment(lib, "crypt32.lib")

namespace muskeg::windows {
namespace {
struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  explicit Handle(HANDLE h = INVALID_HANDLE_VALUE) : value(h) {}
  ~Handle() { if (value != INVALID_HANDLE_VALUE && value != nullptr) CloseHandle(value); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};

template <typename T>
T resolve(HMODULE module, const char* name) {
  FARPROC address = module ? GetProcAddress(module, name) : nullptr;
  T function = nullptr;
  static_assert(sizeof(function) == sizeof(address), "Windows function pointer size mismatch");
  std::memcpy(&function, &address, sizeof(function));
  return function;
}

bool identity(HANDLE h, BY_HANDLE_FILE_INFORMATION& info, bool directory) {
  if (!GetFileInformationByHandle(h, &info)) return false;
  const DWORD attrs = info.dwFileAttributes;
  return !(attrs & FILE_ATTRIBUTE_REPARSE_POINT) &&
      !!(attrs & FILE_ATTRIBUTE_DIRECTORY) == directory &&
      (directory || info.nNumberOfLinks == 1);
}
bool sameIdentity(const BY_HANDLE_FILE_INFORMATION& a, const BY_HANDLE_FILE_INFORMATION& b) {
  return a.dwVolumeSerialNumber == b.dwVolumeSerialNumber &&
      a.nFileIndexHigh == b.nFileIndexHigh && a.nFileIndexLow == b.nFileIndexLow;
}
bool readExact(HANDLE h, std::uint64_t offset, void* out, DWORD size) {
  LARGE_INTEGER at{}; at.QuadPart = static_cast<LONGLONG>(offset);
  DWORD got = 0;
  return SetFilePointerEx(h, at, nullptr, FILE_BEGIN) && ReadFile(h, out, size, &got, nullptr) && got == size;
}
bool pe64(HANDLE h, std::uint64_t size) {
  IMAGE_DOS_HEADER dos{};
  if (!readExact(h, 0, &dos, sizeof(dos)) || dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < 0) return false;
  const auto offset = static_cast<std::uint64_t>(dos.e_lfanew);
  IMAGE_NT_HEADERS64 nt{};
  if (offset > size || size - offset < sizeof(nt) || !readExact(h, offset, &nt, sizeof(nt))) return false;
  return nt.Signature == IMAGE_NT_SIGNATURE && nt.FileHeader.Machine == IMAGE_FILE_MACHINE_AMD64 &&
      nt.FileHeader.SizeOfOptionalHeader >= sizeof(IMAGE_OPTIONAL_HEADER64) &&
      nt.OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC;
}
bool digest(HANDLE h, const VendorDescriptor& desc) {
  BCRYPT_ALG_HANDLE alg = nullptr; BCRYPT_HASH_HANDLE hash = nullptr;
  const wchar_t* name = desc.algorithm == DigestAlgorithm::Sha512 ? BCRYPT_SHA512_ALGORITHM : BCRYPT_SHA256_ALGORITHM;
  if (BCryptOpenAlgorithmProvider(&alg, name, nullptr, 0) < 0) return false;
  DWORD objectSize = 0, result = 0, hashSize = 0;
  bool ok = BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectSize), sizeof(objectSize), &result, 0) >= 0 &&
      BCryptGetProperty(alg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hashSize), sizeof(hashSize), &result, 0) >= 0 &&
      hashSize == (desc.algorithm == DigestAlgorithm::Sha512 ? 64u : 32u) && objectSize > 0;
  std::vector<UCHAR> object(objectSize), output(hashSize), buffer(1024 * 1024);
  if (ok) ok = BCryptCreateHash(alg, &hash, object.data(), objectSize, nullptr, 0, 0) >= 0;
  LARGE_INTEGER zero{};
  if (ok) ok = SetFilePointerEx(h, zero, nullptr, FILE_BEGIN) != FALSE;
  std::uint64_t total = 0;
  while (ok && total < desc.size) {
    DWORD got = 0; DWORD want = static_cast<DWORD>(std::min<std::uint64_t>(buffer.size(), desc.size - total));
    if (!ReadFile(h, buffer.data(), want, &got, nullptr) || got != want || BCryptHashData(hash, buffer.data(), got, 0) < 0) { ok = false; break; }
    total += got;
  }
  if (ok) ok = BCryptFinishHash(hash, output.data(), hashSize, 0) >= 0;
  static constexpr char hex[] = "0123456789abcdef";
  if (ok) {
    std::string actual; actual.reserve(hashSize * 2);
    for (auto byte : output) { actual += hex[byte >> 4]; actual += hex[byte & 15]; }
    ok = actual == desc.digestHex;
  }
  if (hash) BCryptDestroyHash(hash);
  BCryptCloseAlgorithmProvider(alg, 0);
  return ok;
}
bool trusted(HANDLE h, const std::wstring& path, const VendorDescriptor& desc) {
  WINTRUST_FILE_INFO file{}; file.cbStruct = sizeof(file); file.pcwszFilePath = path.c_str(); file.hFile = h;
  WINTRUST_DATA data{}; data.cbStruct = sizeof(data); data.dwUIChoice = WTD_UI_NONE;
  data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN; data.dwUnionChoice = WTD_CHOICE_FILE;
  data.pFile = &file; data.dwStateAction = WTD_STATEACTION_VERIFY;
  data.dwProvFlags = WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT;
  GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
  LONG status = WinVerifyTrust(nullptr, &action, &data);
  bool ok = false;
  if (status == ERROR_SUCCESS) {
    HMODULE library = LoadLibraryExW(L"wintrust.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    auto getProvider = resolve<decltype(&WTHelperProvDataFromStateData)>(library, "WTHelperProvDataFromStateData");
    auto getSigner = resolve<decltype(&WTHelperGetProvSignerFromChain)>(library, "WTHelperGetProvSignerFromChain");
    auto getCert = resolve<decltype(&WTHelperGetProvCertFromChain)>(library, "WTHelperGetProvCertFromChain");
    auto provider = getProvider ? getProvider(data.hWVTStateData) : nullptr;
    auto signer = provider && getSigner ? getSigner(provider, 0, FALSE, 0) : nullptr;
    auto cert = signer && getCert ? getCert(signer, 0) : nullptr;
    if (cert && cert->pCert) {
      DWORD n = CertGetNameStringW(cert->pCert, CERT_NAME_ATTR_TYPE, 0,
          const_cast<char*>(szOID_ORGANIZATION_NAME), nullptr, 0);
      std::vector<wchar_t> org(n);
      ok = n > 1 && CertGetNameStringW(cert->pCert, CERT_NAME_ATTR_TYPE, 0,
          const_cast<char*>(szOID_ORGANIZATION_NAME), org.data(), n) == n &&
          std::wstring(org.data()) == desc.publisher;
    }
    if (library) FreeLibrary(library);
  }
  data.dwStateAction = WTD_STATEACTION_CLOSE;
  WinVerifyTrust(nullptr, &action, &data);
  return ok;
}
}  // namespace

struct AdmittedImage::State {
  std::wstring path;
  std::vector<std::unique_ptr<Handle>> pins;
  BY_HANDLE_FILE_INFORMATION info{};
};
AdmittedImage::AdmittedImage(std::unique_ptr<State> state) : state_(std::move(state)) {}
AdmittedImage::~AdmittedImage() = default;
HANDLE AdmittedImage::handle() const { return state_->pins.back()->value; }
const std::wstring& AdmittedImage::path() const { return state_->path; }

bool AdmittedImage::matchesProcess(HANDLE process) const {
  wchar_t path[32768]; DWORD length = 32768;
  if (!QueryFullProcessImageNameW(process, 0, path, &length)) return false;
  Handle image(CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  BY_HANDLE_FILE_INFORMATION info{};
  return image.value != INVALID_HANDLE_VALUE && identity(image.value, info, false) && sameIdentity(state_->info, info);
}

std::unique_ptr<AdmittedImage> AdmitImage(Vendor vendor, const std::wstring& path) {
  const auto* desc = descriptorFor(vendor);
  // Restrict to canonical drive-absolute paths; reject alternate streams,
  // dot segments, UNC, device paths, forward slashes, and empty components.
  if (!desc || path.size() < 4 || !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
      path[1] != L':' || path[2] != L'\\' || path.find(L'/', 3) != std::wstring::npos ||
      path.find(L':', 2) != std::wstring::npos || path.back() == L'\\') return nullptr;
  const std::wstring rootPath = path.substr(0, 3);
  wchar_t filesystem[MAX_PATH]{};
  if (GetDriveTypeW(rootPath.c_str()) != DRIVE_FIXED ||
      !GetVolumeInformationW(rootPath.c_str(), nullptr, 0, nullptr, nullptr, nullptr, filesystem, MAX_PATH) ||
      _wcsicmp(filesystem, L"NTFS") != 0) return nullptr;
  auto state = std::make_unique<AdmittedImage::State>(); state->path = path;
  auto root = std::make_unique<Handle>(CreateFileW(path.substr(0, 3).c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr));
  BY_HANDLE_FILE_INFORMATION rootInfo{};
  if (root->value == INVALID_HANDLE_VALUE || !identity(root->value, rootInfo, true)) return nullptr;
  state->pins.push_back(std::move(root));
  size_t start = 3;
  for (;;) {
    size_t end = path.find(L'\\', start); bool last = end == std::wstring::npos;
    auto part = path.substr(start, last ? std::wstring::npos : end - start);
    if (part.empty() || part == L"." || part == L".." || part.back() == L' ' || part.back() == L'.') return nullptr;
    std::wstring current = last ? path : path.substr(0, end);
    auto pin = std::make_unique<Handle>(CreateFileW(current.c_str(), last ? GENERIC_READ : (FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES),
        FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | (last ? 0 : FILE_FLAG_BACKUP_SEMANTICS), nullptr));
    BY_HANDLE_FILE_INFORMATION info{};
    if (pin->value == INVALID_HANDLE_VALUE || !identity(pin->value, info, !last)) return nullptr;
    if (last) state->info = info;
    state->pins.push_back(std::move(pin));
    if (last) break;
    start = end + 1;
  }
  HANDLE h = state->pins.back()->value;
  wchar_t finalPath[32768]{};
  DWORD finalLength = GetFinalPathNameByHandleW(h, finalPath, 32768, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  const std::wstring expectedPath = L"\\\\?\\" + path;
  if (!finalLength || finalLength >= 32768 || _wcsicmp(finalPath, expectedPath.c_str()) != 0) return nullptr;
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(h, &size) || size.QuadPart < 0 || static_cast<std::uint64_t>(size.QuadPart) != desc->size ||
      !pe64(h, desc->size) || !digest(h, *desc) || !trusted(h, path, *desc)) return nullptr;
  return std::unique_ptr<AdmittedImage>(new AdmittedImage(std::move(state)));
}
}  // namespace muskeg::windows
