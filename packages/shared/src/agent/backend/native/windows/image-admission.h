#pragma once

#include "vendor-descriptors.h"
#include <windows.h>
#include <memory>
#include <string>

namespace muskeg::windows {

// Keeps the image and every directory in its absolute path open without write
// or delete sharing until the caller has verified the suspended process image.
class AdmittedImage {
 public:
  ~AdmittedImage();
  AdmittedImage(const AdmittedImage&) = delete;
  AdmittedImage& operator=(const AdmittedImage&) = delete;
  HANDLE handle() const;
  const std::wstring& path() const;
  Vendor vendor() const;
  // Reopen the suspended process image path and compare volume/file identity.
  // This must succeed before its primary thread can be resumed.
  bool matchesProcess(HANDLE process) const;
  // A launchable image must occupy a protected single-file runtime directory.
  // Read-only image verification alone can also inspect disposable copies.
  bool hasProtectedRuntimeDirectory() const;

 private:
  struct State;
  explicit AdmittedImage(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<AdmittedImage> AdmitImage(Vendor, const std::wstring&);
};

// path is a broker-owned managed image path, never a session-supplied path.
// All failure cases return null; no caller-provided trust parameters exist.
std::unique_ptr<AdmittedImage> AdmitImage(Vendor vendor, const std::wstring& path);

}  // namespace muskeg::windows
