#include "../vendor-descriptors.h"
#include <string_view>

using namespace muskeg::windows;
static_assert(std::wstring_view(protocolCommandFor(Vendor::Muse)) == L"serve");
static_assert(std::wstring_view(protocolCommandFor(Vendor::Antigravity)) == L"acp");
static_assert(protocolCommandFor(static_cast<Vendor>(-1)) == nullptr);
static_assert(descriptorFor(static_cast<Vendor>(-1)) == nullptr);
int main() { return 0; }
