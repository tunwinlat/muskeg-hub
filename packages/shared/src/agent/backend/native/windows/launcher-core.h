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
  LpacPolicyMismatchCleanupComplete,
  LpacPolicyMismatchCleanupIncomplete,
};

// Internal, unrouted composition. The caller supplies only already-admitted
// ownership; it cannot change the trust policy or choose child handles.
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
  // Borrowed parent ends, valid only for this object's lifetime.
  HANDLE input() const;
  HANDLE output() const;
  HANDLE error() const;

 private:
  struct State;
  explicit LaunchedProcess(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<LaunchedProcess> LaunchPrepared(
      std::unique_ptr<AdmittedImage>, std::unique_ptr<PreparedScope>, LaunchStatus&);
};

// Creates suspended in the job and zero-capability LPAC, then checks process
// identity and effective access policy before resume. No public routing or
// executable selection is provided here; this remains an unqualified candidate.
std::unique_ptr<LaunchedProcess> LaunchPrepared(
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope,
    LaunchStatus& status);
}  // namespace muskeg::windows
