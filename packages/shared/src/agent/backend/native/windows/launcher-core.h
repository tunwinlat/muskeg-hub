#pragma once

#include "image-admission.h"
#include <windows.h>
#include <memory>

namespace muskeg::windows {
class PreparedScope;
enum class LaunchStatus {
  Started,
  InvalidInput,
  FailedCleanupComplete,
  FailedCleanupIncomplete,
  LpacProofUnavailableCleanupComplete,
  LpacProofUnavailableCleanupIncomplete,
};

// Internal, unrouted composition. The caller supplies only already-admitted
// ownership, and connected stdio handles; it cannot change the trust policy.
class LaunchedProcess {
 public:
  ~LaunchedProcess();
  LaunchedProcess(const LaunchedProcess&) = delete;
  LaunchedProcess& operator=(const LaunchedProcess&) = delete;

  // Returns true only after the job reports zero active processes, the held
  // primary process signals, and profile deletion succeeds. This does not
  // independently prove that every descendant process handle has signalled.
  bool cancelAndDrain(DWORD timeoutMs);
  bool running() const;

 private:
  struct State;
  explicit LaunchedProcess(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<LaunchedProcess> LaunchPrepared(
      std::unique_ptr<AdmittedImage>, std::unique_ptr<PreparedScope>, HANDLE, HANDLE, HANDLE, LaunchStatus&);
};

// Creates suspended in the job and zero-capability LPAC, then checks process
// identity. Always refuses before resume until independent effective-ACL proof
// is integrated. No public routing or executable selection is provided here.
std::unique_ptr<LaunchedProcess> LaunchPrepared(
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope,
    HANDLE input, HANDLE output, HANDLE error, LaunchStatus& status);
}  // namespace muskeg::windows
