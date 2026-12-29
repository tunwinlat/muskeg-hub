#define WIN32_LEAN_AND_MEAN
#include "installer-peer.h"

namespace muskeg::windows {
namespace {

struct Token {
  HANDLE handle = nullptr;
  ~Token() { if (handle) CloseHandle(handle); }
};

struct Identity {
  DWORD session = 0;
  TOKEN_STATISTICS statistics{};
  alignas(TOKEN_USER) BYTE user[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  PSID sid() { return reinterpret_cast<TOKEN_USER*>(user)->User.Sid; }
};

bool queryIdentity(HANDLE process, Identity& identity) {
  Token token;
  DWORD size = 0;
  return OpenProcessToken(process, TOKEN_QUERY, &token.handle) &&
      GetTokenInformation(token.handle, TokenSessionId, &identity.session, sizeof(identity.session), &size) &&
      GetTokenInformation(token.handle, TokenStatistics, &identity.statistics, sizeof(identity.statistics), &size) &&
      GetTokenInformation(token.handle, TokenUser, identity.user, sizeof(identity.user), &size) &&
      IsValidSid(identity.sid());
}

enum class PipeEnd { Server, Client };

bool verifyPeer(HANDLE pipe, HANDLE expectedProcess, PipeEnd localEnd) {
  ULONG peerId = 0;
  ULONG peerSession = 0;
  DWORD flags = 0;
  const DWORD expectedId = GetProcessId(expectedProcess);
  if (!expectedId || expectedId == GetCurrentProcessId() ||
      GetFileType(pipe) != FILE_TYPE_PIPE ||
      !GetNamedPipeInfo(pipe, &flags, nullptr, nullptr, nullptr) ||
      ((flags & PIPE_SERVER_END) != 0) != (localEnd == PipeEnd::Server) ||
      WaitForSingleObject(expectedProcess, 0) != WAIT_TIMEOUT) return false;

  const bool identified = localEnd == PipeEnd::Server
      ? GetNamedPipeClientProcessId(pipe, &peerId) && GetNamedPipeClientSessionId(pipe, &peerSession)
      : GetNamedPipeServerProcessId(pipe, &peerId) && GetNamedPipeServerSessionId(pipe, &peerSession);
  if (!identified || peerId != expectedId || peerSession == 0) return false;

  Token impersonation;
  if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &impersonation.handle) ||
      GetLastError() != ERROR_NO_TOKEN) return false;

  Identity local;
  Identity peer;
  if (!queryIdentity(GetCurrentProcess(), local) || !queryIdentity(expectedProcess, peer)) return false;
  const auto& ownerLogon = local.statistics.AuthenticationId;
  const auto& peerLogon = peer.statistics.AuthenticationId;
  return peerSession == local.session && peerSession == peer.session &&
      ownerLogon.HighPart == peerLogon.HighPart && ownerLogon.LowPart == peerLogon.LowPart &&
      EqualSid(local.sid(), peer.sid()) && WaitForSingleObject(expectedProcess, 0) == WAIT_TIMEOUT;
}

}  // namespace

bool VerifyInstallerPipeClient(HANDLE serverPipe, HANDLE expectedClient) {
  return verifyPeer(serverPipe, expectedClient, PipeEnd::Server);
}

bool VerifyInstallerPipeServer(HANDLE clientPipe, HANDLE expectedServer) {
  return verifyPeer(clientPipe, expectedServer, PipeEnd::Client);
}

}  // namespace muskeg::windows
