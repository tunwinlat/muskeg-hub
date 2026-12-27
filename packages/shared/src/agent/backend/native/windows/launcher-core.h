#pragma once

#include "image-admission.h"
#include <windows.h>
#include <memory>

namespace muskeg::windows {
class PreparedScope;

// Internal, unrouted composition. The caller supplies only already-admitted
// ownership, and connected stdio handles; it cannot change the trust policy.
class LaunchedProcess {
 public:
  ~LaunchedProcess();
  LaunchedProcess(const LaunchedProcess&) = delete;
  LaunchedProcess& operator=(const LaunchedProcess&) = delete;

  // Returns true only after the job has drained, the process has signalled,
  // and the AppContainer profile has been deleted. Idempotent after success.
  bool cancelAndDrain(DWORD timeoutMs);
  bool running() const;

 private:
  struct State;
  explicit LaunchedProcess(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<LaunchedProcess> LaunchPrepared(
      std::unique_ptr<AdmittedImage>, std::unique_ptr<PreparedScope>, HANDLE, HANDLE, HANDLE);
};

// Creates suspended in the job and zero-capability AppContainer, verifies the
// process before resume, and owns both inputs until process teardown. No public
// routing or executable selection is provided by this interface.
std::unique_ptr<LaunchedProcess> LaunchPrepared(
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope,
    HANDLE input, HANDLE output, HANDLE error);
}  // namespace muskeg::windows
