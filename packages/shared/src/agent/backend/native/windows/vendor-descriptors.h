#pragma once

#include <cstdint>

// This is deliberately compiled into the launcher. No RPC, environment, or
// configuration value may replace a descriptor's identity or trust policy.
namespace muskeg::windows {

enum class Vendor { Antigravity, Muse };
enum class DigestAlgorithm { Sha256, Sha512 };

struct VendorDescriptor {
  Vendor vendor;
  const wchar_t* version;
  std::uint64_t size;
  DigestAlgorithm algorithm;
  const char* digestHex;
  const wchar_t* publisher;
};

inline constexpr VendorDescriptor kAntigravity{
    Vendor::Antigravity, L"1.6.4", 335365632, DigestAlgorithm::Sha512,
    "23a63ac81eac53b55b62f41638b684a38c80a961a875999e71a14279e6e33858"
    "2264a270c1fa09871006522839c3af8dd1e22a980f14e6e6728c90fced14bb2c",
    L"Google LLC"};
inline constexpr VendorDescriptor kMuse{
    Vendor::Muse, L"1.5.5-R11585.1", 424959224, DigestAlgorithm::Sha256,
    "99312f8592c9cc94ff487e289b81b4828487a3832cbc926ccb214e3dec9445a4",
    L"Meta Platforms, Inc."};

// Unknown numeric enum values must never select a default vendor.
inline constexpr const VendorDescriptor* descriptorFor(Vendor vendor) {
  switch (vendor) {
    case Vendor::Antigravity: return &kAntigravity;
    case Vendor::Muse: return &kMuse;
  }
  return nullptr;
}

// Protocol selection is fixed by the admitted image, never by a launch request.
inline constexpr const wchar_t* protocolCommandFor(Vendor vendor) {
  switch (vendor) {
    case Vendor::Antigravity: return L"acp";
    case Vendor::Muse: return L"serve";
  }
  return nullptr;
}

}  // namespace muskeg::windows
