#pragma once

#include "image-admission.h"
#include <windows.h>
#include <memory>

namespace muskeg::windows {
class PreparedScope;
// Internal fixture-only choice; production callers retain unrestricted tree semantics.
enum class ProcessPolicy { UnrestrictedTree, SingleProcess };
enum class LaunchStatus {
  Started,
  InvalidInput,
  FailedCleanupComplete,
  FailedCleanupIncomplete,
  LpacProofUnavailableCleanupComplete,
  LpacProofUnavailableCleanupIncomplete,
  LpacPolicyMismatchCleanupComplete,
  LpacPolicyMismatchCleanupIncomplete,
  RuntimeRootRefusedCleanupComplete,
  RuntimeRootRefusedCleanupIncomplete,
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
  // Resumed unrestricted trees remain quarantined. Single-process cleanup
  // requires pre-resume kernel policy attestation and the held leader signal.
  // Abrupt host death has no asynchronous profile recovery.
  bool cancelAndDrain(DWORD timeoutMs);
  bool running() const;
  // Borrowed parent ends, valid only for this object's lifetime.
  HANDLE input() const;
  HANDLE output() const;
  HANDLE error() const;
  // Borrowed admitted scope path, valid for this launched object's lifetime.
  const std::wstring& protocolCwd() const;

 private:
  struct State;
  explicit LaunchedProcess(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<LaunchedProcess> LaunchPrepared(
      std::unique_ptr<AdmittedImage>, std::unique_ptr<PreparedScope>, LaunchStatus&, ProcessPolicy);
};

// Creates suspended in the job and zero-capability LPAC with a system working
// directory. Checks process identity, access and image-load policy before
// resume. This candidate has no public routing or executable selection.
std::unique_ptr<LaunchedProcess> LaunchPrepared(
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope,
    LaunchStatus& status, ProcessPolicy policy = ProcessPolicy::UnrestrictedTree);
}  // namespace muskeg::windows
