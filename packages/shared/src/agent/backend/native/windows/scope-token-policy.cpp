#include "scope-token-policy.h"

#include <sddl.h>
#include <string>

namespace muskeg::windows {
namespace {

struct TokenHandle {
  HANDLE value = nullptr;
  ~TokenHandle() { if (value) CloseHandle(value); }
};

std::wstring SidText(PSID sid) {
  LPWSTR text = nullptr;
  if (!ConvertSidToStringSidW(sid, &text)) return {};
  const std::wstring result(text);
  LocalFree(text);
  return result;
}

enum class Access { Allowed, Denied, Unavailable };

Access CheckRead(HANDLE impersonationToken, const std::wstring& rules) {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  const auto sddl = L"O:SYG:SYD:P" + rules;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) return Access::Unavailable;
  GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
  DWORD desired = FILE_READ_DATA;
  MapGenericMask(&desired, &mapping);
  PRIVILEGE_SET privileges{};
  DWORD privilegeBytes = sizeof(privileges);
  DWORD granted = 0;
  BOOL allowed = FALSE;
  const BOOL checked = AccessCheck(descriptor, impersonationToken, desired, &mapping,
      &privileges, &privilegeBytes, &granted, &allowed);
  LocalFree(descriptor);
  if (!checked || privileges.PrivilegeCount != 0) return Access::Unavailable;
  if (allowed && granted == desired) return Access::Allowed;
  if (!allowed && granted == 0) return Access::Denied;
  return Access::Unavailable;
}

}  // namespace

PackageAccessPolicy CheckPackageAccessPolicy(
    HANDLE suspendedProcess, PSID expectedPackage, PSID expectedUser) {
  using Result = PackageAccessPolicy;
  if (!suspendedProcess || suspendedProcess == INVALID_HANDLE_VALUE ||
      !expectedPackage || !IsValidSid(expectedPackage) ||
      !expectedUser || !IsValidSid(expectedUser)) return Result::Unavailable;

  TokenHandle primary;
  if (!OpenProcessToken(suspendedProcess, TOKEN_QUERY | TOKEN_DUPLICATE, &primary.value)) {
    return Result::Unavailable;
  }
  DWORD bytes = 0;
  DWORD isContainer = 0;
  if (!GetTokenInformation(primary.value, TokenIsAppContainer,
          &isContainer, sizeof(isContainer), &bytes)) return Result::Unavailable;
  if (!isContainer) return Result::Mismatch;

  alignas(TOKEN_USER) BYTE userStorage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  alignas(TOKEN_APPCONTAINER_INFORMATION) BYTE packageStorage[
      sizeof(TOKEN_APPCONTAINER_INFORMATION) + SECURITY_MAX_SID_SIZE]{};
  TOKEN_GROUPS capabilities{};
  if (!GetTokenInformation(primary.value, TokenUser, userStorage, sizeof(userStorage), &bytes) ||
      !GetTokenInformation(primary.value, TokenAppContainerSid,
          packageStorage, sizeof(packageStorage), &bytes) ||
      !GetTokenInformation(primary.value, TokenCapabilities,
          &capabilities, sizeof(capabilities), &bytes)) return Result::Unavailable;
  const auto user = reinterpret_cast<const TOKEN_USER*>(userStorage)->User.Sid;
  const auto package = reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(
      packageStorage)->TokenAppContainer;
  if (!user || !package || !EqualSid(user, expectedUser) ||
      !EqualSid(package, expectedPackage) || capabilities.GroupCount != 0) return Result::Mismatch;

  TokenHandle impersonation;
  if (!DuplicateToken(primary.value, SecurityImpersonation, &impersonation.value)) {
    return Result::Unavailable;
  }
  const auto userText = SidText(expectedUser);
  const auto packageText = SidText(expectedPackage);
  if (userText.empty() || packageText.empty()) return Result::Unavailable;

  // The user ACE supplies the normal identity check. The second ACE, when
  // present, distinguishes the package grant from the broad package group.
  const auto userRules = L"(A;;0x1;;;" + userText + L")";
  const auto packageAccess = CheckRead(impersonation.value, userRules +
      L"(A;;0x1;;;" + packageText + L")");
  const auto broadAccess = CheckRead(impersonation.value, userRules +
      L"(A;;0x1;;;S-1-15-2-1)");
  const auto userOnlyAccess = CheckRead(impersonation.value, userRules);
  if (packageAccess != Access::Allowed || userOnlyAccess != Access::Denied ||
      broadAccess == Access::Unavailable) return Result::Unavailable;
  return broadAccess == Access::Denied ? Result::Match : Result::Mismatch;
}

}  // namespace muskeg::windows
