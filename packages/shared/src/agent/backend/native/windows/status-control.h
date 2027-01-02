#pragma once
#include <cstddef>
#include <string>
#include <string_view>
#include <utility>

namespace muskeg::windows {
constexpr size_t kStatusControlFrameMax = 4096;

// Values come exclusively from the authenticated host's reservation, not wire input.
struct StatusControlBinding {
  std::string peer, provider, workspace, profile, attachment, operation;
};

inline bool statusControlText(std::string_view s) {
  if (s.empty() || s.size() > 2048) return false;
  for (size_t i = 0; i < s.size();) {
    const auto a = static_cast<unsigned char>(s[i]);
    if (a < 0x20 || a == 0x7f) return false;
    if (a < 0x80) { ++i; continue; }
    size_t n = a >= 0xc2 && a <= 0xdf ? 2 : a >= 0xe0 && a <= 0xef ? 3 : a >= 0xf0 && a <= 0xf4 ? 4 : 0;
    if (!n || i + n > s.size()) return false;
    for (size_t j = 1; j < n; ++j) if ((static_cast<unsigned char>(s[i+j]) & 0xc0) != 0x80) return false;
    const auto b = static_cast<unsigned char>(s[i+1]);
    if ((a == 0xe0 && b < 0xa0) || (a == 0xed && b >= 0xa0) ||
        (a == 0xf0 && b < 0x90) || (a == 0xf4 && b >= 0x90)) return false;
    i += n;
  }
  return true;
}

inline std::string statusControlQuote(const std::string& value) {
  std::string out = "\"";
  for (char c : value) { if (c == '"' || c == '\\') out += '\\'; out += c; }
  return out + '"';
}

inline std::string statusControlFrame(const StatusControlBinding& b, const char* kind) {
  if ((b.provider != "muse" && b.provider != "antigravity") || !statusControlText(b.peer) ||
      !statusControlText(b.workspace) || !statusControlText(b.profile) ||
      !statusControlText(b.attachment) || !statusControlText(b.operation)) return {};
  auto frame = std::string("{\"version\":1,\"kind\":\"") + kind + "\",\"peer\":" + statusControlQuote(b.peer) +
      ",\"provider\":" + statusControlQuote(b.provider) + ",\"workspace\":" + statusControlQuote(b.workspace) +
      ",\"profile\":" + statusControlQuote(b.profile) + ",\"attachment\":" + statusControlQuote(b.attachment) +
      ",\"operation\":" + statusControlQuote(b.operation) + "}\n";
  return frame.size() <= kStatusControlFrameMax ? frame : std::string{};
}

inline bool statusControlMatches(const StatusControlBinding& b, std::string_view input) {
  const auto expected = statusControlFrame(b, "revoke");
  return !expected.empty() && input.size() <= kStatusControlFrameMax && input == expected;
}

// Worker owns the operation. Call exactly once after authenticating the host
// and stopping all pipe forwarding. No response is sent for an invalid frame;
// the operation is still revoked and drained. `owner.drain()` returns true only
// for the native owner's Drained state. The caller retires this handler after use.
class StatusControlHandler {
 public:
  explicit StatusControlHandler(StatusControlBinding binding) : binding_(std::move(binding)) {}
  StatusControlHandler(const StatusControlHandler&) = delete;
  StatusControlHandler& operator=(const StatusControlHandler&) = delete;
 private:
  friend class BoundStatusOperation;
  template <typename Owner>
  std::string handle(Owner& owner, std::string_view input) {
    if (used_) return {};
    used_ = true;
    const bool valid = statusControlMatches(binding_, input);
    owner.revoke();
    const bool drained = owner.drain();
    if (!valid) return {};
    return statusControlFrame(binding_, drained ? "Drained" : "Quarantined");
  }
  StatusControlBinding binding_;
  bool used_ = false;
};
}  // namespace muskeg::windows
