#pragma once

#include <windows.h>
#include <memory>
#include <string>

namespace muskeg::windows {

class PreparedScope {
 public:
  ~PreparedScope();
  const std::wstring& workspace() const;
  const std::wstring& providerProfile() const;
  const std::wstring& callerLocalAppData() const;
  PSID packageSid() const;
  PSID userSid() const;

  // Call once launch is abandoned or the job and its processes have drained.
  // Reports profile cleanup failure. The scope directories remain quarantined.
  bool deleteProfileAfterDrain();

 private:
  struct State;
  explicit PreparedScope(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring&);
};

// The trusted host generates a fresh random ID (32 lowercase hex digits).
// Never accept an ID or filesystem path directly from a session or provider.
std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring& id);

}  // namespace muskeg::windows
