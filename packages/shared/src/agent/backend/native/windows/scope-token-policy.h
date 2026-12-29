#pragma once

#include <windows.h>

namespace muskeg::windows {

enum class PackageAccessPolicy { Match, Mismatch, Unavailable };

// Checks one effective access policy on the caller's held, suspended process.
// The caller supplies the user and package SIDs from the trusted admission.
// Only Match qualifies on Windows builds where the policy has been validated.
PackageAccessPolicy CheckPackageAccessPolicy(
    HANDLE suspendedProcess, PSID expectedPackage, PSID expectedUser);

}  // namespace muskeg::windows
