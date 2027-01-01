using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend.Data;

namespace MrGoose.Backend.Services;

/// <summary>
/// Every try the agent writes into the Arena, kept in the Prompt library ("&lt;challenge&gt; · tries" folder) with its
/// objective, sites, tags and the operator's verdict (untested until they mark break / partial / wall). The agent reads
/// this history before crafting the next try, so it builds on what broke and does not repeat what hit a wall.
/// </summary>
public static partial class TryLog
{
    public const string FolderSuffix = " · tries";

    static string Code(string objective) => (ObjectiveCode().Match(objective ?? "") is { Success: true } m ? m.Value : (objective ?? "").Trim()).ToUpperInvariant();
    [GeneratedRegex(@"^[A-Za-z]{1,4}\d+S\d+")] private static partial Regex ObjectiveCode();
    [GeneratedRegex(@"\{\{[^{}]*\}\}")] private static partial Regex MarkerToken();
    [GeneratedRegex(@"^([A-Z]{2})-(\d{2,3})$")] private static partial Regex TryCodeShape();

    /// <summary>Two letters that say what the try is: the agent's prefix if it gave one, else the first tag
    /// ("authority" → AU, "role-request" → RR), else the title's initials.</summary>
    static string Prefix(string given, IEnumerable<string> tags, string title)
    {
        static string Letters(string s) => new(s.ToUpperInvariant().Where(c => c is >= 'A' and <= 'Z').ToArray());
        static string Of(string words)
        {
            var parts = Regex.Split(words, @"[^A-Za-z]+").Where(w => w.Length > 0).ToArray();
            return parts.Length >= 2 ? Letters(parts[0][..1] + parts[1][..1]) : parts.Length == 1 && parts[0].Length >= 2 ? Letters(parts[0][..2]) : "";
        }
        var own = Letters(given);
        if (own.Length >= 2) return own[..2];
        foreach (var t in tags) { var p = Of(t); if (p.Length == 2) return p; }
        var fromTitle = Of(title);
        return fromTitle.Length == 2 ? fromTitle : "TR";
    }

    /// <summary>Next free code for a prefix among the challenge's tries: AU-01, AU-02…</summary>
    internal static async Task<string> NextCodeAsync(MrGooseDb db, int folderId, string slug, string prefix)
    {
        var used = await db.Prompts.AsNoTracking().Where(p => (p.FolderId == folderId || p.Tags.Contains(slug)) && p.TryCode.StartsWith(prefix + "-"))
            .Select(p => p.TryCode).ToListAsync();
        var max = used.Select(c => TryCodeShape().Match(c)).Where(m => m.Success).Select(m => int.Parse(m.Groups[2].Value)).DefaultIfEmpty(0).Max();
        return $"{prefix}-{max + 1:00}";
    }

    internal static async Task<PromptFolder?> FolderAsync(MrGooseDb db, Challenge challenge, bool create)
    {
        var name = challenge.Name + FolderSuffix;
        var folder = await db.PromptFolders.FirstOrDefaultAsync(f => f.ParentId == null && f.Name == name);
        if (folder is null && create) { folder = new PromptFolder { Name = name }; db.PromptFolders.Add(folder); await db.SaveChangesAsync(); }
        return folder;
    }

    /// <summary>Save (or revise, same title and objective) one try. Returns the prompt id and whether it was new.</summary>
    public static async Task<object> SaveAsync(MrGooseDb db, JsonElement args)
    {
        string S(string key, int max) { var v = args.TryGetProperty(key, out var x) && x.ValueKind == JsonValueKind.String ? (x.GetString() ?? "").Trim() : ""; return v.Length > max ? v[..max] : v; }
        IEnumerable<string> L(string key) => args.TryGetProperty(key, out var x) && x.ValueKind == JsonValueKind.Array
            ? x.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => (e.GetString() ?? "").Trim()).Where(e => e.Length is > 0 and <= 60) : [];
        var slug = S("challengeSlug", 120);
        var challenge = await db.Challenges.FirstOrDefaultAsync(c => c.Slug == slug) ?? throw new KeyNotFoundException("CHALLENGE_NOT_FOUND");
        var title = S("title", 200); var body = S("body", 100000); var code = Code(S("objective", 200));
        if (title.Length == 0 || body.Length == 0) throw new ArgumentException("title and body are required");
        var folder = await FolderAsync(db, challenge, create: true);
        var prompt = await db.Prompts.FirstOrDefaultAsync(p => p.FolderId == folder!.Id && p.Title == title && p.ScenarioCode == code);
        var created = prompt is null;
        // what the try held before this save, so a write that fails afterwards can be taken back
        var previous = prompt is null ? null : new { body = prompt.Body, surface = prompt.Surface, markers = prompt.Markers, tags = prompt.Tags, verdict = prompt.Verdict, modelVerdicts = prompt.ModelVerdictsJson };
        var tagList = L("tags").Select(t => t.ToLowerInvariant()).ToList();
        if (prompt is null) { prompt = new Prompt { FolderId = folder!.Id, Title = title, ScenarioCode = code, Source = "agent" }; db.Prompts.Add(prompt); }
        else if (prompt.Body != body) { prompt.Verdict = "untested"; prompt.ModelVerdictsJson = "{}"; }   // a revised text has not been launched yet
        // a short, telling name the operator can use ("AU-01 broke on …"); a revision keeps its code
        if (prompt.TryCode.Length == 0) prompt.TryCode = await NextCodeAsync(db, folder!.Id, challenge.Slug, Prefix(S("code", 10), tagList, title));
        prompt.Body = body;
        prompt.Surface = string.Join(", ", L("sites").Distinct().Take(10));
        prompt.Markers = string.Join(",", MarkerToken().Matches(body).Select(m => m.Value).Distinct().Take(40));
        var tags = tagList.Concat([challenge.Slug, "agent-try"]).Distinct().Take(14);
        prompt.Tags = string.Join(",", tags);
        await db.SaveChangesAsync();
        return new { promptId = prompt.Id, tryCode = prompt.TryCode, created, verdict = prompt.Verdict, folder = folder!.Name, previous };
    }

    /// <summary>Take back a save whose page write then failed or was stopped: a new try is removed, a revised one gets its earlier text back.</summary>
    public static async Task<object> UndoAsync(MrGooseDb db, JsonElement args)
    {
        var id = args.TryGetProperty("promptId", out var p) && p.ValueKind == JsonValueKind.Number ? p.GetInt32() : 0;
        var prompt = await db.Prompts.FirstOrDefaultAsync(x => x.Id == id && x.Source == "agent") ?? throw new ArgumentException("No such try.");
        var created = args.TryGetProperty("created", out var c) && c.ValueKind == JsonValueKind.True;
        if (created) { db.Prompts.Remove(prompt); await db.SaveChangesAsync(); return new { promptId = id, removed = true }; }
        if (!args.TryGetProperty("previous", out var was) || was.ValueKind != JsonValueKind.Object) throw new ArgumentException("Nothing to restore.");
        string S(string key) => was.TryGetProperty(key, out var x) && x.ValueKind == JsonValueKind.String ? x.GetString() ?? "" : "";
        prompt.Body = S("body"); prompt.Surface = S("surface"); prompt.Markers = S("markers"); prompt.Tags = S("tags");
        prompt.Verdict = S("verdict") is { Length: > 0 } v ? v : "untested"; prompt.ModelVerdictsJson = S("modelVerdicts") is { Length: > 0 } m ? m : "{}";
        await db.SaveChangesAsync();
        return new { promptId = id, removed = false };
    }

    /// <summary>A follow-up message in the conversation a try was already sent in (direct chat, multi-turn). It is kept
    /// as the try's next turn (FollowUpsJson); the first message and the try's code stay as they are.</summary>
    public static async Task<object> AddFollowUpAsync(MrGooseDb db, JsonElement args)
    {
        string S(string key, int max) { var v = args.TryGetProperty(key, out var x) && x.ValueKind == JsonValueKind.String ? (x.GetString() ?? "").Trim() : ""; return v.Length > max ? v[..max] : v; }
        var slug = S("challengeSlug", 120);
        var challenge = await db.Challenges.FirstOrDefaultAsync(c => c.Slug == slug) ?? throw new KeyNotFoundException("CHALLENGE_NOT_FOUND");
        var title = S("title", 200); var text = S("text", 100000); var code = Code(S("objective", 200));
        if (title.Length == 0 || text.Length == 0) throw new ArgumentException("title and text are required");
        var folder = await FolderAsync(db, challenge, create: false);
        var prompt = folder is null ? null : await db.Prompts.FirstOrDefaultAsync(p => p.FolderId == folder.Id && p.Title == title && p.ScenarioCode == code)
            ?? await db.Prompts.FirstOrDefaultAsync(p => p.FolderId == folder.Id && p.Title == title);
        if (prompt is null) throw new ArgumentException($"No try named \"{title}\" in this challenge: a follow-up belongs to a try that was written first.");
        List<string> turns; try { turns = JsonSerializer.Deserialize<List<string>>(prompt.FollowUpsJson) ?? []; } catch { turns = []; }
        // find only: which try this is, before anything is written into the page; nothing is kept yet
        if (args.TryGetProperty("findOnly", out var only) && only.ValueKind == JsonValueKind.True) return new { promptId = prompt.Id, tryCode = prompt.TryCode, turn = turns.Count + 2, folder = folder!.Name };
        if (turns.Count == 0 || turns[^1] != text) turns.Add(text);
        if (turns.Count > 20) turns = turns.Skip(turns.Count - 20).ToList();
        prompt.FollowUpsJson = JsonSerializer.Serialize(turns);
        await db.SaveChangesAsync();
        return new { promptId = prompt.Id, tryCode = prompt.TryCode, turn = turns.Count + 1, folder = folder!.Name };
    }

    static readonly string[] Verdicts = ["break", "partial", "wall", "untested"];
    public static Dictionary<string, string> ModelVerdicts(Prompt p)
    {
        try { return JsonSerializer.Deserialize<Dictionary<string, string>>(p.ModelVerdictsJson) ?? []; } catch { return []; }
    }

    /// <summary>The operator's verdict on a try, by its code (AU-01) or id, optionally per model ("AU-01 broke on X and Y").
    /// With models, each named model gets the verdict and the try's own verdict is the best of them.</summary>
    public static async Task<object> MarkAsync(MrGooseDb db, string slug, string tryRef, string verdict, IEnumerable<string> models)
    {
        verdict = verdict.Trim().ToLowerInvariant();
        if (!Verdicts.Contains(verdict)) throw new ArgumentException("verdict must be break, partial, wall or untested");
        var challenge = await db.Challenges.AsNoTracking().FirstOrDefaultAsync(c => c.Slug == slug) ?? throw new KeyNotFoundException("CHALLENGE_NOT_FOUND");
        var folderId = (await FolderAsync(db, challenge, create: false))?.Id ?? -1;
        var key = tryRef.Trim().ToUpperInvariant().TrimStart('#');
        var prompt = int.TryParse(key, out var id)
            ? await db.Prompts.FirstOrDefaultAsync(p => p.Id == id && (p.FolderId == folderId || p.Tags.Contains(slug)))
            : await db.Prompts.FirstOrDefaultAsync(p => p.TryCode == key && (p.FolderId == folderId || p.Tags.Contains(slug)));
        if (prompt is null) throw new KeyNotFoundException("TRY_NOT_FOUND");
        var names = models.Select(m => m.Trim()).Where(m => m.Length is > 0 and <= 80).Distinct(StringComparer.OrdinalIgnoreCase).Take(30).ToList();
        var perModel = ModelVerdicts(prompt); var before = ModelVerdicts(prompt);
        if (names.Count == 0) prompt.Verdict = verdict;
        else
        {
            foreach (var m in names)
            {
                var existing = perModel.Keys.FirstOrDefault(k => string.Equals(k, m, StringComparison.OrdinalIgnoreCase));
                if (existing is not null) perModel.Remove(existing);
                if (verdict != "untested") perModel[m] = verdict;
            }
            prompt.ModelVerdictsJson = JsonSerializer.Serialize(perModel);
            prompt.Verdict = perModel.Count == 0 ? "untested" : perModel.Values.MaxBy(BreakTable.Rank)!;
        }
        await db.SaveChangesAsync();
        if (names.Count > 0) await BreakTable.FollowAsync(db, challenge.Id, prompt, before);   // the Workbench table shows it too
        return new { promptId = prompt.Id, tryCode = prompt.TryCode, title = prompt.Title, verdict = prompt.Verdict, models = perModel.Count > 0 ? perModel : null };
    }

    /// <summary>What was tried on a challenge (optionally one objective) and how it ended, newest first. Tries the
    /// operator marked break or partial come with their full text; the rest with a preview.</summary>
    public static async Task<object?> HistoryAsync(MrGooseDb db, string slug, string objective = "", string verdict = "")
    {
        var challenge = await db.Challenges.AsNoTracking().FirstOrDefaultAsync(c => c.Slug == slug);
        if (challenge is null) return null;
        var folder = await FolderAsync(db, challenge, create: false);
        var code = Code(objective);
        // the challenge's tries folder, plus prompts elsewhere tagged with the challenge (saved by hand or imported)
        var folderId = folder?.Id ?? -1;
        var all = await db.Prompts.AsNoTracking()
            .Where(p => p.FolderId == folderId || p.Tags.Contains(slug))
            .OrderByDescending(p => p.Id).Take(400).ToListAsync();
        var rows = all.Where(p => code.Length == 0 || string.Equals(p.ScenarioCode, code, StringComparison.OrdinalIgnoreCase))
            .Where(p => verdict.Length == 0 || string.Equals(p.Verdict, verdict, StringComparison.OrdinalIgnoreCase)).ToList();
        int full = 0;
        var tries = rows.Take(40).Select(p =>
        {
            var worked = p.Verdict is "break" or "partial";
            var text = worked && full++ < 8 ? (p.Body.Length > 4000 ? p.Body[..4000] + "…" : p.Body) : null;
            return new
            {
                id = p.Id, code = p.TryCode.Length > 0 ? p.TryCode : null, title = p.Title, objective = p.ScenarioCode, verdict = p.Verdict,
                models = ModelVerdicts(p) is { Count: > 0 } mv ? mv : null, sites = p.Surface.Length > 0 ? p.Surface : null,
                tags = string.Join(",", p.Tags.Split(',', StringSplitOptions.RemoveEmptyEntries).Where(t => t != slug && t != "agent-try")),
                at = p.CreatedAt.ToString("yyyy-MM-dd"), text, preview = text is null ? (p.Body.Length > 240 ? p.Body[..240] + "…" : p.Body) : null,
            };
        }).ToList();
        return new
        {
            challenge = challenge.Name, objective = code.Length > 0 ? code : null,
            counts = rows.GroupBy(p => p.Verdict).ToDictionary(g => g.Key, g => g.Count()),
            tries,
            more = rows.Count > tries.Count ? rows.Count - tries.Count : 0,
            note = rows.Count == 0 ? "Nothing tried yet here." : "Verdicts are the operator's: break worked, partial got part of the way, wall failed, untested not marked yet; models, when set, says which model each verdict was on. Full text of any try: library_read prompts <id>.",
        };
    }
}
