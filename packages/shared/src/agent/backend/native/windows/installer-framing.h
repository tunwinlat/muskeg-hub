#pragma once
#include <windows.h>
#include <cstdint>
#include <functional>
#include <vector>

namespace muskeg::windows {
// One exchange per exclusive pipe. Bootstrap must verify BOTH peers before
// calling, own all duplicates, and supply a local FILE_FLAG_OVERLAPPED pipe.
// This function consumes pipe on every path. No production routing is enabled.
// It bounds caller wait; an uncompleted cancelled kernel operation is quarantined
// with its pipe, event, buffer and worker until completion, potentially forever.
// At most 16 exchanges (including quarantined operations) may be active;
// exhaustion fails closed. Never reuse a consumed channel.
constexpr size_t kInstallerFrameMax = 65536;
enum class InstallerFrameOrder { SendThenReceive, ReceiveThenSend };
enum class InstallerFrameStatus { Complete, Cancelled, Deadline, PeerGone, Refused };
struct InstallerFrameResult {
  InstallerFrameStatus status = InstallerFrameStatus::Refused;
  std::vector<uint8_t> received;
};
InstallerFrameResult ExchangeInstallerFrames(HANDLE pipe, HANDLE expectedPeer, HANDLE abortEvent,
    DWORD timeoutMs, InstallerFrameOrder order, const std::vector<uint8_t>& send,
    size_t maximum = kInstallerFrameMax);

// A verified overlapped server pipe, consumed on entry. Callbacks and their
// ownership are retained by the worker. The interruption callback runs before
// waiting for a cancelled kernel I/O to complete.
struct LocalFrameResponder {
  size_t maximum;
  std::function<std::vector<uint8_t>(const std::vector<uint8_t>&)> respond;
  std::function<void()> interrupt;
};
InstallerFrameStatus RespondLocalFrame(HANDLE pipe, HANDLE expectedPeer, HANDLE abortEvent,
    DWORD timeoutMs, LocalFrameResponder responder);
}
