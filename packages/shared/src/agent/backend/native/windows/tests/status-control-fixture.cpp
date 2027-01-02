#include "../status-control.h"
#include <cassert>
#include <iostream>
using namespace muskeg::windows;
struct Owner {
  bool success; int revoked = 0, drained = 0;
  void revoke() { ++revoked; }
  bool drain() { ++drained; return success; }
};
int main(int argc, char**) {
  StatusControlBinding binding{"peer-1", "muse", "canonical-workspace", "canonical-profile", "a", "o"};
  const auto request = statusControlFrame(binding, "revoke");
  if (argc > 1) { std::cout << request; return 0; }
  Owner ok{true}; StatusControlHandler handler(binding);
  auto reply = handler.handle(ok, request);
  assert(ok.revoked == 1 && ok.drained == 1 && !reply.empty());
  assert(handler.handle(ok, request).empty() && ok.revoked == 1);
  Owner bad{false}; StatusControlHandler other(binding);
  assert(other.handle(bad, request) == statusControlFrame(binding, "Quarantined"));
  Owner invalid{true}; StatusControlHandler invalidHandler(binding);
  assert(invalidHandler.handle(invalid, request + "x").empty());
  assert(invalid.revoked == 1 && invalid.drained == 1);
  binding.workspace = std::string("\xc0\x80", 2);
  assert(statusControlFrame(binding, "revoke").empty());
  std::cout << reply;
}
