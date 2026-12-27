// Offline ACP/MSP fixture compiled only by the installed Windows Settings test.
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <string_view>

namespace fs = std::filesystem;

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring_view(argv[1]) == L"--version") {
        std::cout << FIXTURE_VERSION << '\n';
        return 0;
    }
    if (argc != 5) return 2;
    const std::wstring_view provider(argv[1]), outcome(argv[2]);
    if (provider != L"muse" && provider != L"antigravity") return 2;
    if (outcome != L"hold" && outcome != L"fail" && outcome != L"success") return 2;
    const fs::path account(argv[3]), event(argv[4]);
    const bool muse = provider == L"muse";
    bool connected = fs::exists(account);
    auto record = [&event](const char* value) { std::ofstream(event) << value; };
    auto connect = [&] { std::ofstream(account) << "fixture"; connected = true; };

    std::string line;
    while (std::getline(std::cin, line)) {
        // The real host transport writes a numeric id followed by the method.
        const auto idKey = line.find("\"id\":");
        if (idKey == std::string::npos) continue;
        const auto idStart = idKey + 5;
        const auto idEnd = line.find_first_not_of("0123456789", idStart);
        const auto methodKey = line.find(",\"method\":\"", idStart);
        if (idEnd == idStart || methodKey == std::string::npos) return 2;
        const auto methodStart = methodKey + 11;
        const auto methodEnd = line.find('"', methodStart);
        if (methodEnd == std::string::npos) return 2;
        const auto id = line.substr(idStart, idEnd - idStart);
        const auto method = line.substr(methodStart, methodEnd - methodStart);
        auto respond = [&id](const char* payload) {
            std::cout << "{\"jsonrpc\":\"2.0\",\"id\":" << id << "," << payload << "}" << std::endl;
        };
        if (method == "initialize") {
            respond(muse ? R"("result":{"experimentalApi":true})"
                         : R"("result":{"protocolVersion":1,"authMethods":[{"id":"oauth-personal"}]})");
        } else if (!muse && method == "session/new") {
            respond(connected
                ? R"("result":{"sessionId":"fixture","models":{"availableModels":[{"modelId":"fixture-model","name":"Fixture model"}]}})"
                : R"("error":{"code":-32000})");
        } else if (!muse && method == "authenticate") {
            record("login-started");
            if (outcome == L"hold") continue;
            if (outcome == L"success") connect();
            respond(connected ? R"("result":{})" : R"("error":{"code":-32001})");
        } else if (muse && method == "account/read") {
            respond(connected ? R"("result":{"state":"accountLogin","credentialRequired":false})"
                              : R"("result":{"state":"loggedOut","credentialRequired":true})");
        } else if (muse && method == "model/list") {
            respond(R"("result":{"models":[{"modelId":"fixture-model","displayLabel":"Fixture model"}]})");
        } else if (muse && method == "account/loginStart") {
            record("login-started");
            respond(R"("result":{"verificationUrl":"https://auth.meta.com/fixture","userCode":"FIXTURE-ONLY"})");
            if (outcome == L"hold") continue;
            if (outcome == L"success") connect();
            std::cout << "{\"jsonrpc\":\"2.0\",\"method\":\"account/loginCompleted\",\"params\":{\"outcome\":\""
                      << (connected ? "granted" : "denied") << "\"}}" << std::endl;
        } else if (muse && method == "account/loginCancel") {
            record("login-cancelled");
            respond(R"("result":{})");
        } else {
            respond(R"("error":{"code":-32601})");
        }
    }
    return 0;
}
