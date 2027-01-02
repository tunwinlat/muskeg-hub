#define WIN32_LEAN_AND_MEAN
#include "status-forwarding.h"
#include <array>
#include <new>

namespace muskeg::windows {
namespace {
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value) CloseHandle(value); }
};
constexpr DWORD kChunkSize = 4096;
}

struct StatusForwarding::State {
  enum class Direction { Input, Output, Diagnostics };
  struct Pump {
    State* owner = nullptr;
    Direction direction{};
    Handle event, thread;

    static DWORD WINAPI Run(void* argument) noexcept {
      auto& pump = *static_cast<Pump*>(argument);
      HANDLE waits[] = {pump.owner->stop.value, pump.owner->ready.value};
      if (WaitForMultipleObjects(2, waits, FALSE, INFINITE) == WAIT_OBJECT_0 + 1) pump.copy();
      return 0;
    }

    bool hostTransfer(BYTE* bytes, DWORD size, DWORD& actual, bool write) const {
      if (!owner->active() || !ResetEvent(event.value)) return false;
      OVERLAPPED operation{};
      operation.hEvent = event.value;
      const auto pipe = owner->dataHandle;
      const auto started = write ? WriteFile(pipe, bytes, size, nullptr, &operation)
                                 : ReadFile(pipe, bytes, size, nullptr, &operation);
      if (started) return GetOverlappedResult(pipe, &operation, &actual, FALSE) && owner->active();
      if (GetLastError() != ERROR_IO_PENDING) return false;
      HANDLE waits[] = {owner->stop.value, owner->host, event.value};
      if (WaitForMultipleObjects(3, waits, FALSE, INFINITE) != WAIT_OBJECT_0 + 2) {
        CancelIoEx(pipe, &operation);
        // Retain the stack buffer, event and pipe through kernel completion.
        GetOverlappedResult(pipe, &operation, &actual, TRUE);
        return false;
      }
      return GetOverlappedResult(pipe, &operation, &actual, FALSE) && owner->active();
    }

    void copy() const {
      std::array<BYTE, kChunkSize> bytes{};
      while (owner->active()) {
        DWORD read = 0;
        if (direction == Direction::Input) {
          if (!hostTransfer(bytes.data(), kChunkSize, read, false)) return;
        } else {
          const auto source = direction == Direction::Output ? owner->output : owner->error;
          if (!ReadFile(source, bytes.data(), kChunkSize, &read, nullptr)) return;
        }
        if (!read || read > kChunkSize) return;
        // Status exposes only protocol bytes. Drain and discard provider diagnostics.
        if (direction == Direction::Diagnostics) continue;
        DWORD offset = 0;
        while (offset < read && owner->active()) {
          DWORD written = 0;
          const auto count = read - offset;
          const auto ok = direction == Direction::Input
              ? WriteFile(owner->input, bytes.data() + offset, count, &written, nullptr) != FALSE
              : hostTransfer(bytes.data() + offset, count, written, true);
          if (!ok || !written || written > count) return;
          offset += written;
        }
      }
    }
  };
  std::unique_ptr<StatusServerPipe> data;
  HANDLE dataHandle, host, input, output, error;
  Handle stop, ready;
  std::array<Pump, 3> pumps{};

  bool active() const {
    HANDLE waits[] = {stop.value, host};
    return WaitForMultipleObjects(2, waits, FALSE, 0) == WAIT_TIMEOUT;
  }
};

StatusForwarding::StatusForwarding(std::unique_ptr<State> state) : state_(std::move(state)) {}
StatusForwarding::~StatusForwarding() { stopAndJoin(); }

std::unique_ptr<StatusForwarding> StatusForwarding::Start(std::unique_ptr<StatusServerPipe> data,
    HANDLE host, HANDLE providerInput, HANDLE providerOutput, HANDLE providerError) {
  if (!data || data->kind_ != RendezvousKind::StatusData || !host ||
      !providerInput || !providerOutput || !providerError) return {};
  const auto pipe = data->value_;
  auto state = std::unique_ptr<State>(new (std::nothrow) State{
      std::move(data), pipe, host, providerInput, providerOutput, providerError, {}, {}, {}});
  if (!state) return {};
  auto forwarding = std::unique_ptr<StatusForwarding>(new (std::nothrow) StatusForwarding(std::move(state)));
  if (!forwarding) return {};
  auto& x = *forwarding->state_;
  x.stop.value = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  x.ready.value = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!x.stop.value || !x.ready.value || !x.active()) return {};
  x.pumps[0].direction = State::Direction::Input;
  x.pumps[1].direction = State::Direction::Output;
  x.pumps[2].direction = State::Direction::Diagnostics;
  for (auto& pump : x.pumps) {
    pump.owner = &x;
    if (pump.direction != State::Direction::Diagnostics) {
      pump.event.value = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      if (!pump.event.value) return {};
    }
    pump.thread.value = CreateThread(nullptr, 0, State::Pump::Run, &pump, 0, nullptr);
    if (!pump.thread.value) return {};
  }
  if (!x.active() || !SetEvent(x.ready.value)) return {};
  return forwarding;
}

bool StatusForwarding::stopAndJoin() noexcept {
  if (!state_) return closed_;
  auto& x = *state_;
  if (x.stop.value) SetEvent(x.stop.value);
  HANDLE threads[3]{};
  DWORD count = 0;
  for (const auto& pump : x.pumps) {
    if (pump.thread.value) threads[count++] = pump.thread.value;
  }
  if (count) {
    // The stop latch precedes cancellation. Retry for an I/O call that enters
    // the kernel after the first CancelSynchronousIo sees no pending request.
    // Cancel all workers before waiting so one blocked pipe cannot starve another.
    while (WaitForMultipleObjects(count, threads, TRUE, 0) != WAIT_OBJECT_0) {
      for (DWORD i = 0; i < count; ++i) CancelSynchronousIo(threads[i]);
      if (WaitForMultipleObjects(count, threads, TRUE, 10) == WAIT_OBJECT_0) break;
    }
  }
  // The data endpoint closes only after the last kernel borrower has exited.
  closed_ = x.data->close();
  state_.reset();
  return closed_;
}
}  // namespace muskeg::windows
