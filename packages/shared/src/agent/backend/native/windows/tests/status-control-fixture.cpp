#include "../status-control.h"
#include <cassert>
#include <iostream>
using namespace muskeg::windows;
int main(int argc, char**) {
  StatusControlBinding binding{"peer-1", "muse", "canonical-workspace", "canonical-profile", "a", "o"};
  const auto request = statusControlFrame(binding, "revoke");
  if (argc > 1) { std::cout << request; return 0; }
  assert(statusControlMatches(binding, request));
  assert(!statusControlMatches(binding, request + "x"));
  auto otherBinding = binding;
  otherBinding.operation = "another-operation";
  assert(!statusControlMatches(binding, statusControlFrame(otherBinding, "revoke")));
  auto reply = statusControlFrame(binding, "Drained");
  binding.workspace = std::string("\xc0\x80", 2);
  assert(statusControlFrame(binding, "revoke").empty());
  std::cout << reply;
}
