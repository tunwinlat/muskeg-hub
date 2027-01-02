#pragma once
#include "installer-rendezvous.h"
#include "installer-framing.h"

namespace muskeg::windows {
// Installed bootstrap must admit the broker image and supply its held process
// handle and the fresh launch nonce. Open verifies both named-pipe endpoints.
class StatusHostConnection {
 public:
  static std::unique_ptr<StatusHostConnection> Open(const wchar_t* nonce, HANDLE admittedBroker,
      DWORD timeoutMs, HANDLE abort);
  ~StatusHostConnection();
  StatusHostConnection(const StatusHostConnection&) = delete;
  StatusHostConnection& operator=(const StatusHostConnection&) = delete;

  // Borrowed overlapped duplex endpoint. The host bridge owns and joins its
  // data I/O before destruction, independently of the control exchange.
  HANDLE data() const { return data_; }
  // Consumes the control endpoint in one bounded, length-prefixed exchange.
  InstallerFrameResult retire(const std::vector<uint8_t>& request, DWORD timeoutMs, HANDLE abort);

 private:
  StatusHostConnection() = default;
  HANDLE broker_ = nullptr;
  HANDLE data_ = INVALID_HANDLE_VALUE;
  HANDLE control_ = INVALID_HANDLE_VALUE;
};
}  // namespace muskeg::windows
