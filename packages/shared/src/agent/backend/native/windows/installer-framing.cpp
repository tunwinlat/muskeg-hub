#define WIN32_LEAN_AND_MEAN
#include "installer-framing.h"
#include <atomic>
#include <memory>
#include <new>

namespace muskeg::windows {
namespace {
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
std::atomic<unsigned> active{0};
struct Exchange {
  bool admitted = false;
  Exchange() {
    const unsigned prior = active.fetch_add(1, std::memory_order_relaxed);
    admitted = prior < 16;
    if (!admitted) active.fetch_sub(1, std::memory_order_relaxed);
  }
  ~Exchange() { if (admitted) active.fetch_sub(1, std::memory_order_relaxed); }
  Handle pipe, peer, cancel;
  ULONGLONG deadline = 0;
  InstallerFrameOrder order{};
  LocalFrameResponder responder{kInstallerFrameMax, {}, {}};
  bool interrupted = false;
  std::vector<uint8_t> send, received;
  InstallerFrameStatus status = InstallerFrameStatus::Refused;
  void notifyInterrupt() noexcept {
    if (interrupted) return;
    interrupted = true;
    try { if (responder.interrupt) responder.interrupt(); } catch (...) {}
  }
};

DWORD remaining(ULONGLONG deadline) {
  const ULONGLONG now = GetTickCount64();
  return now >= deadline ? 0 : static_cast<DWORD>(deadline - now);
}
bool duplicate(HANDLE source, Handle& target) {
  return source && DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(),
      &target.value, 0, FALSE, DUPLICATE_SAME_ACCESS);
}

bool transfer(Exchange& x, void* data, DWORD length, bool writing) {
  auto bytes = static_cast<uint8_t*>(data);
  DWORD offset = 0;
  while (offset < length) {
    const DWORD left = remaining(x.deadline);
    if (!left || WaitForSingleObject(x.cancel.value, 0) != WAIT_TIMEOUT ||
        WaitForSingleObject(x.peer.value, 0) != WAIT_TIMEOUT) return false;
    Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    if (!event.value) return false;
    OVERLAPPED operation{};
    operation.hEvent = event.value;
    DWORD count = 0;
    const BOOL done = writing ? WriteFile(x.pipe.value, bytes + offset, length - offset, &count, &operation)
                              : ReadFile(x.pipe.value, bytes + offset, length - offset, &count, &operation);
    if (!done) {
      if (GetLastError() != ERROR_IO_PENDING) return false;
      HANDLE waits[] = {event.value, x.cancel.value, x.peer.value};
      const DWORD outcome = WaitForMultipleObjects(3, waits, FALSE, remaining(x.deadline));
      if (outcome != WAIT_OBJECT_0) {
        CancelIoEx(x.pipe.value, &operation);
        x.notifyInterrupt();
        // This worker and its stack remain alive until completion, even when the
        // caller has timed out. ERROR_NOT_FOUND can mean completion raced cancel.
        GetOverlappedResult(x.pipe.value, &operation, &count, TRUE);
        return false;
      }
      if (!GetOverlappedResult(x.pipe.value, &operation, &count, FALSE)) return false;
    }
    if (!count || count > length - offset) return false;
    offset += count;
  }
  return remaining(x.deadline) && WaitForSingleObject(x.cancel.value, 0) == WAIT_TIMEOUT &&
      WaitForSingleObject(x.peer.value, 0) == WAIT_TIMEOUT;
}

bool sendFrame(Exchange& x) {
  const auto n = static_cast<uint32_t>(x.send.size());
  uint8_t header[4] = {static_cast<uint8_t>(n >> 24), static_cast<uint8_t>(n >> 16),
                       static_cast<uint8_t>(n >> 8), static_cast<uint8_t>(n)};
  return transfer(x, header, sizeof(header), true) &&
      (x.send.empty() || transfer(x, x.send.data(), n, true));
}
bool receiveFrame(Exchange& x) {
  uint8_t header[4]{};
  if (!transfer(x, header, sizeof(header), false)) return false;
  const uint32_t n = (static_cast<uint32_t>(header[0]) << 24) |
      (static_cast<uint32_t>(header[1]) << 16) | (static_cast<uint32_t>(header[2]) << 8) | header[3];
  if (n > x.responder.maximum) return false;
  x.received.resize(n);
  return !n || transfer(x, x.received.data(), n, false);
}
DWORD WINAPI runExchange(void* argument) {
  std::unique_ptr<std::shared_ptr<Exchange>> owner(static_cast<std::shared_ptr<Exchange>*>(argument));
  Exchange& x = **owner;
  try {
    bool ok = false;
    if (x.responder.respond) {
      if (receiveFrame(x)) {
        x.send = x.responder.respond(x.received);
        ok = !x.send.empty() && x.send.size() <= x.responder.maximum && sendFrame(x);
      }
    } else {
      ok = x.order == InstallerFrameOrder::SendThenReceive
          ? sendFrame(x) && receiveFrame(x) : receiveFrame(x) && sendFrame(x);
    }
    if (ok && remaining(x.deadline) && WaitForSingleObject(x.cancel.value, 0) == WAIT_TIMEOUT &&
        WaitForSingleObject(x.peer.value, 0) == WAIT_TIMEOUT) x.status = InstallerFrameStatus::Complete;
  } catch (...) { x.status = InstallerFrameStatus::Refused; }
  if (x.status != InstallerFrameStatus::Complete) x.notifyInterrupt();
  return 0;
}
}  // namespace

static InstallerFrameResult exchangeLocalFrames(HANDLE pipe, HANDLE expectedPeer, HANDLE abortEvent,
    DWORD timeoutMs, InstallerFrameOrder order, const std::vector<uint8_t>& send, LocalFrameResponder responder) {
  Handle consumed{pipe};
  InstallerFrameResult result;
  if (!pipe || pipe == INVALID_HANDLE_VALUE || timeoutMs == 0 || timeoutMs > 30000 ||
      !responder.maximum || responder.maximum > kInstallerFrameMax || send.size() > responder.maximum ||
      (order != InstallerFrameOrder::SendThenReceive &&
      order != InstallerFrameOrder::ReceiveThenSend)) return result;
  const ULONGLONG deadline = GetTickCount64() + timeoutMs;
  try {
    auto state = std::make_shared<Exchange>();
    if (!state->admitted) return result;
    state->pipe.value = consumed.value; consumed.value = nullptr;
    if (!duplicate(expectedPeer, state->peer) || !(state->cancel.value = CreateEventW(nullptr, TRUE, FALSE, nullptr))) return result;
    state->deadline = deadline;
    state->order = order;
    state->responder = std::move(responder);
    state->send = send;
    const DWORD peerState = WaitForSingleObject(state->peer.value, 0);
    const DWORD abortState = abortEvent ? WaitForSingleObject(abortEvent, 0) : WAIT_TIMEOUT;
    if (peerState != WAIT_TIMEOUT || abortState != WAIT_TIMEOUT || !remaining(state->deadline)) {
      result.status = peerState == WAIT_OBJECT_0 ? InstallerFrameStatus::PeerGone :
          abortState == WAIT_OBJECT_0 ? InstallerFrameStatus::Cancelled :
          !remaining(state->deadline) ? InstallerFrameStatus::Deadline : InstallerFrameStatus::Refused;
      return result;
    }
    auto argument = std::unique_ptr<std::shared_ptr<Exchange>>(new (std::nothrow) std::shared_ptr<Exchange>(state));
    if (!argument) return result;
    Handle thread{CreateThread(nullptr, 0, runExchange, argument.get(), 0, nullptr)};
    if (!thread.value) return result;
    argument.release();
    HANDLE waits[] = {thread.value, state->peer.value, abortEvent};
    const DWORD outcome = WaitForMultipleObjects(abortEvent ? 3 : 2, waits, FALSE, remaining(state->deadline));
    if (outcome == WAIT_OBJECT_0 && remaining(state->deadline) &&
        WaitForSingleObject(state->peer.value, 0) == WAIT_TIMEOUT &&
        (!abortEvent || WaitForSingleObject(abortEvent, 0) == WAIT_TIMEOUT)) {
      result.status = state->status;
      if (result.status == InstallerFrameStatus::Complete) result.received = std::move(state->received);
    } else {
      SetEvent(state->cancel.value);
      result.status = WaitForSingleObject(state->peer.value, 0) == WAIT_OBJECT_0 ? InstallerFrameStatus::PeerGone :
          (abortEvent && WaitForSingleObject(abortEvent, 0) == WAIT_OBJECT_0) ? InstallerFrameStatus::Cancelled :
          outcome == WAIT_TIMEOUT || !remaining(state->deadline) ? InstallerFrameStatus::Deadline : InstallerFrameStatus::Refused;
    }
  } catch (...) { result.status = InstallerFrameStatus::Refused; }
  return result;
}

InstallerFrameResult ExchangeInstallerFrames(HANDLE pipe, HANDLE expectedPeer, HANDLE abortEvent,
    DWORD timeoutMs, InstallerFrameOrder order, const std::vector<uint8_t>& send, size_t maximum) {
  return exchangeLocalFrames(pipe, expectedPeer, abortEvent, timeoutMs, order, send, {maximum, {}, {}});
}

InstallerFrameStatus RespondLocalFrame(HANDLE pipe, HANDLE expectedPeer, HANDLE abortEvent,
    DWORD timeoutMs, LocalFrameResponder responder) {
  if (!responder.respond) {
    Handle consumed{pipe};
    return InstallerFrameStatus::Refused;
  }
  return exchangeLocalFrames(pipe, expectedPeer, abortEvent, timeoutMs, InstallerFrameOrder::ReceiveThenSend,
      {}, std::move(responder)).status;
}
}
