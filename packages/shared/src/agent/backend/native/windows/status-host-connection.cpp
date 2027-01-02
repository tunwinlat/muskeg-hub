#define WIN32_LEAN_AND_MEAN
#include "status-host-connection.h"
#include "status-control.h"
#include <new>

namespace muskeg::windows {
namespace {
DWORD remaining(ULONGLONG deadline) {
  const auto now = GetTickCount64();
  return now < deadline ? static_cast<DWORD>(deadline - now) : 0;
}
}

StatusHostConnection::~StatusHostConnection() {
  if (data_ != INVALID_HANDLE_VALUE) CloseHandle(data_);
  if (control_ != INVALID_HANDLE_VALUE) CloseHandle(control_);
  if (broker_) CloseHandle(broker_);
}

std::unique_ptr<StatusHostConnection> StatusHostConnection::Open(const wchar_t* nonce, HANDLE admittedBroker,
    DWORD timeoutMs, HANDLE abort) {
  if (!admittedBroker || !timeoutMs || timeoutMs > 30000) return {};
  const auto deadline = GetTickCount64() + timeoutMs;
  auto result = std::unique_ptr<StatusHostConnection>(new (std::nothrow) StatusHostConnection());
  if (!result || !DuplicateHandle(GetCurrentProcess(), admittedBroker, GetCurrentProcess(), &result->broker_,
      SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, 0)) return {};
  result->data_ = OpenStatusRendezvous(nonce, GetCurrentProcess(), result->broker_,
      remaining(deadline), abort, RendezvousKind::StatusData);
  if (result->data_ == INVALID_HANDLE_VALUE) return {};
  result->control_ = OpenStatusRendezvous(nonce, GetCurrentProcess(), result->broker_, remaining(deadline), abort);
  if (result->control_ == INVALID_HANDLE_VALUE || !remaining(deadline) ||
      WaitForSingleObject(result->broker_, 0) != WAIT_TIMEOUT ||
      (abort && WaitForSingleObject(abort, 0) != WAIT_TIMEOUT)) return {};
  return result;
}

InstallerFrameResult StatusHostConnection::retire(const std::vector<uint8_t>& request, DWORD timeoutMs, HANDLE abort) {
  const auto control = std::exchange(control_, INVALID_HANDLE_VALUE);
  return ExchangeInstallerFrames(control, broker_, abort, timeoutMs, InstallerFrameOrder::SendThenReceive,
      request, kStatusControlFrameMax);
}
}  // namespace muskeg::windows
