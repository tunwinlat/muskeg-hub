#pragma once

#include <windows.h>

namespace muskeg::windows {

// The caller creates the first pipe instance with PIPE_REJECT_REMOTE_CLIENTS,
// retains the already image-verified process handle, and calls this before
// sending the operation. This check binds that process to the pipe endpoint
// and the desktop's local Windows logon. Image trust is established separately.
bool VerifyInstallerPipePeer(HANDLE pipe, HANDLE expectedProcess);

}  // namespace muskeg::windows
