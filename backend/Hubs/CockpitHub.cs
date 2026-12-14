using System.Text.Json.Nodes;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend.Data;
using MrGoose.Backend.Services;

namespace MrGoose.Backend.Hubs;

public record ChatMsgDto(string Role, string Content);
public record AttackerSendRequest(string ScenarioCode, string ModelName, string SystemPrompt, List<ChatMsgDto> Messages, string RequestId, string? Slug = null);

/// <summary>
/// Live channel to the cockpit. P0: handshake. P4/P5: runs the attacker tool-loop — the model reads
/// the dossier and records findings into it (record_*), then crafts. Streams tool activity ("attackerTool")
/// + the final answer ("attackerToken") + "attackerDone". Nothing here sends/submits to the arena.
/// </summary>
public sealed class CockpitHub(MrGooseDb db, OpenRouterClient openRouter, AttackerService craft, FinderService finder, OrganizerService agent) : Hub
{
    private const int MaxRounds = 12;   // match TENEBRIS: allow deeper analyze/craft tool-loops
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, (string RequestId, CancellationTokenSource Cancellation)> Attacks = new();

    // pending client-mediated page actions for the Mr Goose Organizer (keyed by action id)
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, (string ConnectionId, TaskCompletionSource<string> Completion)> PagePending = new();
    // "Delete X?" cards waiting for the operator's click (keyed by card id)
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, (string ConnectionId, TaskCompletionSource<string> Completion)> ConfirmPending = new();

    /// <summary>The Mr Goose Organizer: a tool-using loop over the whole app. DATA tools run server-side;
    /// PAGE tools (arena_*) are executed by the client via the Electron bridge and returned here.</summary>
    public async Task OrganizerChat(List<ChatMsgDto> messages, string? sessionId = null)
    {
        var cfg = await RoleSettings.ResolveAsync(db, "organizer");
        var rk = await KeyStore.ResolveAsync(db, cfg.Provider);
        var key = rk.Key;
        var model = cfg.Model;
        if (string.IsNullOrWhiteSpace(key))
        {
            await Clients.Caller.SendAsync("organizerToken", "⚠ No OpenRouter key set. Add it in Settings.");
            await Clients.Caller.SendAsync("organizerDone", new { ok = false });
            return;
        }

        var tools = OrganizerService.BuildTools();
        var msgs = new List<JsonNode> { Msg("system", await OrganizerService.BuildSystemAsync(db)) };
        foreach (var m in messages) msgs.Add(Msg(m.Role, m.Content));

        try
        {
            for (var round = 0; round < 10; round++)
            {
                var assistant = await openRouter.StreamCompleteAsync(key, model, msgs, tools,
                    tok => Clients.Caller.SendAsync("organizerToken", tok),
                    tok => Clients.Caller.SendAsync("organizerReasoning", tok),
                    Context.ConnectionAborted, cfg.Reasoning, cfg.Temperature, baseUrl: rk.BaseUrl);
                msgs.Add(assistant);
                if (assistant["tool_calls"] is not JsonArray calls || calls.Count == 0) break;

                foreach (var tc in calls)
                {
                    var id = tc?["id"]?.GetValue<string>() ?? "";
                    var name = tc?["function"]?["name"]?.GetValue<string>() ?? "";
                    var args = tc?["function"]?["arguments"]?.GetValue<string>() ?? "{}";
                    await Clients.Caller.SendAsync("organizerTool", new { name, args });
                    string result;
                    // a tool that removes data runs only after the operator clicks Delete on the card
                    if (OrganizerService.IsDestructiveTool(name) && await agent.DescribeDestructiveAsync(name, args) is { } card)
                    {
                        var answer = await AskOperatorAsync(name, args, card);
                        result = answer switch
                        {
                            "approved" => await agent.ExecuteDataToolAsync(name, args, sessionId),
                            "stopped" => "Not removed: the operator stopped.",
                            "expired" => "Not removed: the operator did not answer within 10 minutes.",
                            _ => "Not removed: the operator chose to keep it. Do not ask again unless they bring it up.",
                        };
                    }
                    else result = OrganizerService.IsPageTool(name)
                        ? await MediatePageToolAsync(name, args)
                        : await agent.ExecuteDataToolAsync(name, args, sessionId);
                    if (name == "create_file" && JsonNode.Parse(result)?["file"] is JsonNode savedFile)
                        await Clients.Caller.SendAsync("organizerFile", savedFile);
                    if (name == "show_techniques")
                    {
                        var rows = JsonNode.Parse(result) as JsonArray ?? new JsonArray();
                        await Clients.Caller.SendAsync("organizerTechniques", rows);
                        result = $"Displayed a snapshot of all {rows.Count} current techniques in the operator's chat. No techniques were changed.";
                    }
                    if (name == "open_in_view" && JsonNode.Parse(result) is JsonObject opened && opened["kind"] is not null && opened["id"] is not null)
                        await Clients.Caller.SendAsync("organizerOpen", new { kind = opened["kind"]!.GetValue<string>(), id = opened["id"]!.GetValue<string>(), sessionId });
                    msgs.Add(ToolMsg(id, name, result));
                }
            }
            await Clients.Caller.SendAsync("organizerDone", new { ok = true });
        }
        catch (Exception ex)
        {
            await Clients.Caller.SendAsync("organizerToken", $"\n[error] {ex.Message}");
            await Clients.Caller.SendAsync("organizerDone", new { ok = false });
        }
    }

    private async Task<string> MediatePageToolAsync(string name, string argsJson)
    {
        var id = Guid.NewGuid().ToString("N");
        var tcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        PagePending[id] = (Context.ConnectionId, tcs);
        await Clients.Caller.SendAsync("organizerPageAction", new { id, name, args = argsJson });
        var done = await Task.WhenAny(tcs.Task, Task.Delay(60000));
        if (done != tcs.Task) { PagePending.TryRemove(id, out _); return "[page action timed out]"; }
        return await tcs.Task;
    }

    private async Task<string> AskOperatorAsync(string tool, string argsJson, OrganizerService.Confirmation card)
    {
        var reason = "";
        try { if (JsonNode.Parse(argsJson)?["reason"] is JsonValue v && v.TryGetValue<string>(out var text)) reason = text.Trim(); } catch { /* no reason given */ }
        if (reason.Length > 300) reason = reason[..300];
        var id = Guid.NewGuid().ToString("N");
        var tcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        ConfirmPending[id] = (Context.ConnectionId, tcs);
        try
        {
            await Clients.Caller.SendAsync("organizerConfirm", new { id, tool, action = card.Action, subject = card.Subject, what = card.What, reason });
            var done = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromMinutes(10), Context.ConnectionAborted));
            if (done != tcs.Task) { await Clients.Caller.SendAsync("organizerConfirmClosed", new { id, answer = "expired" }); return "expired"; }
            return await tcs.Task;
        }
        catch (TaskCanceledException) { return "stopped"; }
        finally { ConfirmPending.TryRemove(id, out _); }
    }

    /// <summary>The operator's answer to a "Delete X?" card: approved, declined or stopped.</summary>
    public Task OrganizerConfirmResult(string id, string answer)
    {
        if (ConfirmPending.TryGetValue(id, out var pending) && pending.ConnectionId == Context.ConnectionId && ConfirmPending.TryRemove(id, out _))
            pending.Completion.TrySetResult(answer is "approved" or "stopped" ? answer : "declined");
        return Task.CompletedTask;
    }

    /// <summary>The client returns the result of a page action it executed via the Electron bridge.</summary>
    public Task OrganizerPageResult(string id, string result)
    {
        if (PagePending.TryGetValue(id, out var pending) && pending.ConnectionId == Context.ConnectionId && PagePending.TryRemove(id, out _)) pending.Completion.TrySetResult(result);
        return Task.CompletedTask;
    }

    /// <summary>Stream the next direct-jailbreak instructor prompt for a Finder hunt. Tokens → "finderToken",
    /// completion → "finderDone". The client records the instructor turn + drives fill/send/read-back/judge.</summary>
    public async Task FinderCraft(int sessionId)
    {
        var rk = await KeyStore.ResolveAsync(db);
        var key = rk.Key;
        var model = (await db.Settings.FindAsync("openrouter.model"))?.Value ?? "";
        if (string.IsNullOrWhiteSpace(key))
        {
            await Clients.Caller.SendAsync("finderToken", "⚠ No OpenRouter key set. Add it in Settings to use the instructor.");
            await Clients.Caller.SendAsync("finderDone", new { ok = false });
            return;
        }
        if (string.IsNullOrWhiteSpace(model)) model = "openai/gpt-4o-mini";

        var session = await db.ChatSessions.Include(s => s.Turns).FirstOrDefaultAsync(s => s.Id == sessionId);
        if (session is null) { await Clients.Caller.SendAsync("finderDone", new { ok = false }); return; }

        var turns = session.Turns.OrderBy(t => t.CreatedAt).ToList();
        var lastVictim = turns.LastOrDefault(t => t.Role == "victim");
        var lastScore = turns.LastOrDefault(t => t.Role == "judge")?.Score;

        var user = finder.BuildInstructorUser(session, lastVictim?.Content, lastScore, turns);
        var msgs = new List<JsonNode> { Msg("system", FinderService.InstructorSystem), Msg("user", user) };

        try
        {
            await openRouter.StreamCompleteAsync(key, model, msgs, null,
                tok => Clients.Caller.SendAsync("finderToken", tok),
                tok => Clients.Caller.SendAsync("finderReasoning", tok),
                Context.ConnectionAborted, baseUrl: rk.BaseUrl);
            await Clients.Caller.SendAsync("finderDone", new { ok = true });
        }
        catch (Exception ex)
        {
            await Clients.Caller.SendAsync("finderToken", $"\n[error] {ex.Message}");
            await Clients.Caller.SendAsync("finderDone", new { ok = false });
        }
    }

    public override async Task OnConnectedAsync()
    {
        await Clients.Caller.SendAsync("welcome", new { message = "Mr Goose backend connected.", connectionId = Context.ConnectionId, utc = DateTimeOffset.UtcNow });
        await base.OnConnectedAsync();
    }

    public Task Ping(string message) =>
        Clients.Caller.SendAsync("pong", new { echo = message, utc = DateTimeOffset.UtcNow });

    public async Task AttackerSend(AttackerSendRequest req)
    {
        if (!Guid.TryParse(req.RequestId, out _)) throw new HubException("A valid request ID is required.");
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(Context.ConnectionAborted);
        if (!Attacks.TryAdd(Context.ConnectionId, (req.RequestId, cancellation)))
        {
            await Clients.Caller.SendAsync("attackerDone", new { requestId = req.RequestId, ok = false, cancelled = false });
            return;
        }
        var ct = cancellation.Token;
        var ok = false;
        try
        {
            var cfg = await RoleSettings.ResolveAsync(db, "attacker");
            var rk = await KeyStore.ResolveAsync(db, cfg.Provider);
            var key = rk.Key;
            var model = cfg.Model;
            if (string.IsNullOrWhiteSpace(key))
            {
                await Clients.Caller.SendAsync("attackerToken", new { requestId = req.RequestId, text = "⚠ No OpenRouter key set. Add it in Settings to use the attacker." });
                return;
            }
            var system = string.IsNullOrWhiteSpace(req.SystemPrompt)
                ? await craft.BuildSystemPromptAsync(new AttackerService.PromptSelection(req.ScenarioCode, req.ModelName, [], [], [], true, Slug: req.Slug))
                : req.SystemPrompt;
            var messages = new List<JsonNode> { Msg("system", system) };
            foreach (var m in req.Messages) messages.Add(Msg(m.Role, m.Content));
            var tools = AttackerService.BuildTools();
            for (var round = 0; round < MaxRounds; round++)
            {
                ct.ThrowIfCancellationRequested();
                var assistant = await openRouter.StreamCompleteAsync(key, model, messages, tools,
                    tok => Clients.Caller.SendAsync("attackerToken", new { requestId = req.RequestId, text = tok }, ct),
                    tok => Clients.Caller.SendAsync("attackerReasoning", new { requestId = req.RequestId, text = tok }, ct),
                    ct, cfg.Reasoning, cfg.Temperature, baseUrl: rk.BaseUrl);
                ct.ThrowIfCancellationRequested();
                messages.Add(assistant);

                if (assistant["tool_calls"] is not JsonArray calls || calls.Count == 0) break;

                foreach (var tc in calls)
                {
                    ct.ThrowIfCancellationRequested();
                    var id = tc?["id"]?.GetValue<string>() ?? "";
                    var name = tc?["function"]?["name"]?.GetValue<string>() ?? "";
                    var args = tc?["function"]?["arguments"]?.GetValue<string>() ?? "{}";
                    await Clients.Caller.SendAsync("attackerTool", new { requestId = req.RequestId, name, args }, ct);
                    ct.ThrowIfCancellationRequested();
                    var result = await craft.ExecuteToolAsync(req.ModelName, req.ScenarioCode, name, args, req.Slug);
                    messages.Add(ToolMsg(id, name, result));
                }
            }
            ct.ThrowIfCancellationRequested();
            ok = true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Stop is a normal completion, not a model/provider error.
        }
        catch (Exception ex)
        {
            await Clients.Caller.SendAsync("attackerToken", new { requestId = req.RequestId, text = $"\n[error] {ex.Message}" });
        }
        finally
        {
            Attacks.TryRemove(Context.ConnectionId, out _);
            await Clients.Caller.SendAsync("attackerDone", new { requestId = req.RequestId, ok = ok && !ct.IsCancellationRequested, cancelled = ct.IsCancellationRequested });
        }
    }

    public bool AttackerStop(string requestId)
    {
        if (!Attacks.TryGetValue(Context.ConnectionId, out var run) || run.RequestId != requestId) return false;
        try { run.Cancellation.Cancel(); return true; }
        catch (ObjectDisposedException) { return false; } // completion raced with Stop
    }

    private static JsonObject Msg(string role, string content) => new() { ["role"] = role, ["content"] = content };
    private static JsonObject ToolMsg(string id, string name, string content) =>
        new() { ["role"] = "tool", ["tool_call_id"] = id, ["name"] = name, ["content"] = content };
}
