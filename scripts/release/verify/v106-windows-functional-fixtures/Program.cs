// Synthetic, offline MSP peer for installed functional smoke only. Never a vendor binary.
using System.Text.Json;
using System.Text.Json.Nodes;

if (!(args.Length == 1 && args[0] == "serve") &&
    !(args.Length == 2 && args[0] == "serve" && args[1] == "--no-session-log")) return 2;
bool ephemeral = args.Length == 2;
string? root = Environment.GetEnvironmentVariable("XDG_DATA_HOME");
if (ephemeral && (string.IsNullOrEmpty(root) || !Path.IsPathFullyQualified(root))) return 2;
string session = "synthetic-muse-session", turn = "synthetic-muse-turn";
bool started = false, posture = false, active = false, permissionPending = false;
void Send(object message) { Console.Out.WriteLine(JsonSerializer.Serialize(message)); Console.Out.Flush(); }
void Reply(JsonNode? id, object result) => Send(new { jsonrpc = "2.0", id, result });
void Event(string method, object parameters) => Send(new { jsonrpc = "2.0", method, @params = parameters });
void Complete(string text) {
    Event("item/completed", new { sessionId = session, item = new { turnId = turn, itemId = "synthetic-item", kind = "agentMessage", text } });
    Event("turn/completed", new { sessionId = session, turnId = turn, terminal = "completed" });
    active = false;
}
string? line;
while ((line = Console.ReadLine()) != null) {
    try {
        if (line.Length > 1048576) return 3;
        var msg = JsonNode.Parse(line)?.AsObject() ?? throw new Exception();
        if ((string?)msg["jsonrpc"] != "2.0") return 3;
        string? method = (string?)msg["method"];
        JsonNode? id = msg["id"] is JsonNode rawId ? JsonNode.Parse(rawId.ToJsonString()) : null;
        JsonNode? p = msg["params"];
        switch (method) {
            case "initialize":
                Reply(id, new { experimentalApi = true, sessionDurability = ephemeral ? "ephemeral" : "durable", museHome = ephemeral ? Path.Combine(root!, "muse") : "synthetic-no-profile" });
                break;
            case "initialized": break;
            case "account/read": Reply(id, new { state = "envKey", credentialRequired = false }); break;
            case "model/list": Reply(id, new { models = new[] { new { modelId = "synthetic-muse-model", displayLabel = "Synthetic fixture (offline)" } } }); break;
            case "session/start":
                if (started || (string?)p?["modelId"] != "synthetic-muse-model" || (string?)p?["approvalMode"] != "denyUnmatched" || p?["approvalRules"] is not JsonArray rules || rules.Count != 0 || (string?)p?["workspaceRoot"] is not string workspace || !Path.IsPathFullyQualified(workspace)) return 3;
                started = true;
                Reply(id, new { session = new { sessionId = session, modelId = "synthetic-muse-model", workspaceRoot = workspace, activeTurnId = (string?)null, path = ephemeral ? "" : "synthetic-fixture-no-log" } });
                break;
            case "session/setApprovalMode":
                if (!started || (string?)p?["sessionId"] != session || (string?)p?["mode"] != "denyUnmatched") return 3;
                posture = true; Reply(id, new { status = "accepted", applyOutcome = "noop", effectiveMode = new { mode = "denyUnmatched" } }); break;
            case "turn/start":
                if (!posture || active || (string?)p?["sessionId"] != session || p?["input"] is not JsonArray input || input.Count != 1 || (string?)input[0]?["type"] != "text") return 3;
                var prompt = (string?)input[0]?["text"];
                if (prompt != "SYNTHETIC_MUSE_COMPLETE" && prompt != "SYNTHETIC_MUSE_PERMISSION" && prompt != "SYNTHETIC_MUSE_HOLD") return 3;
                active = true; Reply(id, new { turnId = turn, disposition = "started" });
                if (prompt == "SYNTHETIC_MUSE_COMPLETE") Complete("SYNTHETIC_MUSE_COMPLETE_OK");
                else if (prompt == "SYNTHETIC_MUSE_HOLD") Event("item/completed", new { sessionId = session, item = new { turnId = turn, itemId = "synthetic-pid", kind = "agentMessage", text = "SYNTHETIC_MUSE_HOLD_PID=" + Environment.ProcessId } });
                else { permissionPending = true; Event("approval/requested", new { sessionId = session, turnId = turn, approvalId = "synthetic-approval", currentRequirementId = new { approvalId = "synthetic-approval", sourceIndex = 0 }, protectedWrite = false, subject = new { kind = "fileAccess", access = "read", path = "synthetic-permission.txt" }, availableChoices = new[] { new { choiceId = "deny", decision = "denied", scope = "once" }, new { choiceId = "allow", decision = "approved", scope = "once" } } }); }
                break;
            case "approval/decide":
                string? choice = (string?)p?["choiceId"];
                if (!active || !permissionPending || (string?)p?["sessionId"] != session || (string?)p?["approvalId"] != "synthetic-approval" || (choice != "allow" && choice != "deny")) return 3;
                permissionPending = false; Reply(id, new { }); Complete("SYNTHETIC_MUSE_PERMISSION_" + choice.ToUpperInvariant()); break;
            case "turn/interrupt":
                if (!active || (string?)p?["sessionId"] != session) return 3;
                Reply(id, new { }); Event("turn/completed", new { sessionId = session, turnId = turn, terminal = "cancelled" }); active = false; permissionPending = false; break;
            default: return 3;
        }
    } catch (Exception) { return 3; }
}
return 0;
