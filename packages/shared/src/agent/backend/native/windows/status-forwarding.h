#pragma once
#include "installer-rendezvous.h"

namespace muskeg::windows {
// One serialized broker owns the forwarding and the provider operation.
// The provider ends and the pinned host handle are borrowed until stopAndJoin.
class StatusForwarding {
 public:
  static std::unique_ptr<StatusForwarding> Start(std::unique_ptr<StatusServerPipe> data,
      HANDLE host, HANDLE providerInput, HANDLE providerOutput, HANDLE providerError);
  ~StatusForwarding();
  StatusForwarding(const StatusForwarding&) = delete;
  StatusForwarding& operator=(const StatusForwarding&) = delete;

  // A failed data-end close withholds retirement authority.
  bool stopAndJoin() noexcept;

 private:
  struct State;
  explicit StatusForwarding(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  bool closed_ = true;
};
}  // namespace muskeg::windows
