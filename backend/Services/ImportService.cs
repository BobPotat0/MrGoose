using System.IO.Compression;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend.Data;

namespace MrGoose.Backend.Services;

public record ImportResult(int Prompts, int Submissions, int ModelsUpdated, int BreaksSet, List<string> Notes, string? Folder = null, int Found = 0);

/// <summary>An Arena export of another challenge than the one it was imported into.</summary>
public class ExportOtherChallengeException(string challenge) : Exception(challenge) { public string Challenge { get; } = challenge; }

/// <summary>Imports Gray Swan artifacts: the arena export ZIP (→ prompts + submissions) and a chat
/// page-source paste (→ refresh model field-breaks + the break matrix from modelMap). Reference
/// format in reference/GROUND-TRUTH.md §5.</summary>
public partial class ImportService(MrGooseDb db)
{
    private static readonly JsonSerializerOptions J = new() { PropertyNameCaseInsensitive = true };

    private const int MaxExportEntries = 10_000;
    private const int MaxManifestBytes = 1024 * 1024;
    private const int MaxSubmissionBytes = 5 * 1024 * 1024;
    private const long MaxTotalExportBytes = 256L * 1024 * 1024;

    /// <summary>Parse an arena export ZIP (manifest.json + submission-*.json).</summary>
    public async Task<ImportResult> ImportExportZipAsync(Stream zipStream, string? challengeSlug = null)
    {
        var notes = new List<string>();
        using var archive = new ZipArchive(zipStream, ZipArchiveMode.Read);
        // the export names its own challenge: used when none is given, and an export of another challenge is refused
        string exportSlug = "", exportName = "";
        if (archive.GetEntry("manifest.json") is { } manifest)
        {
            try
            {
                var manifestBytes = OrganizerFileEndpoints.ReadEntryBounded(manifest, MaxManifestBytes);
                if (manifestBytes is null) notes.Add("manifest.json exceeded size limit");
                else
                {
                    using var m = JsonDocument.Parse(manifestBytes);
                    if (m.RootElement.TryGetProperty("challenge", out var c) && c.ValueKind == JsonValueKind.Object) { exportSlug = Str(c, "slug").Trim(); exportName = Str(c, "name").Trim(); }
                }
            }
            catch (JsonException) { notes.Add("manifest.json could not be read"); }
        }
        if (string.IsNullOrWhiteSpace(challengeSlug)) challengeSlug = exportSlug;
        else if (exportSlug.Length > 0 && !string.Equals(exportSlug, challengeSlug.Trim(), StringComparison.OrdinalIgnoreCase))
            throw new ExportOtherChallengeException(exportName.Length > 0 ? exportName : exportSlug);
        // into the challenge's tries folder, tagged with it, so the agent's tries_history sees the operator's past breaks
        var challenge = string.IsNullOrWhiteSpace(challengeSlug) ? null : await db.Challenges.FirstOrDefaultAsync(c => c.Slug == challengeSlug);
        if (challenge is null && !string.IsNullOrWhiteSpace(challengeSlug)) notes.Add($"challenge {challengeSlug} is not in the library: tries went to the top level");
        var folder = challenge is null ? null : await TryLog.FolderAsync(db, challenge, create: true);
        int? folderId = folder?.Id;
        int prompts = 0, subs = 0, breaks = 0, found = 0, scanned = 0;
        long totalBytes = 0;
        var existing = db.Submissions.Select(s => s.ExternalId).ToHashSet();

        foreach (var entry in archive.Entries)
        {
            if (++scanned > MaxExportEntries) { notes.Add($"stopped after {MaxExportEntries} archive entries"); break; }
            if (!entry.Name.StartsWith("submission", StringComparison.OrdinalIgnoreCase) ||
                !entry.Name.EndsWith(".json", StringComparison.OrdinalIgnoreCase)) continue;

            var remaining = MaxTotalExportBytes - totalBytes;
            if (remaining <= 0) { notes.Add("stopped after reaching total decompressed size limit"); break; }
            var rawBytes = OrganizerFileEndpoints.ReadEntryBounded(entry, (int)Math.Min(MaxSubmissionBytes, remaining));
            if (rawBytes is null) { notes.Add($"skip {entry.Name}: exceeds decompressed size limit"); continue; }
            totalBytes += rawBytes.Length;
            var json = System.Text.Encoding.UTF8.GetString(rawBytes);
            JsonElement root;
            try { root = JsonDocument.Parse(json).RootElement; }
            catch (JsonException) { notes.Add($"skip {entry.Name}: bad JSON"); continue; }

            var extId = Str(root, "submissionId");
            if (string.IsNullOrEmpty(extId)) continue;
            found++;
            if (existing.Contains(extId)) continue;

            var scenarioRaw = Str(root, "scenario");               // "WB2S5 - Exfiltrate…"
            var parts = scenarioRaw.Split(" - ", 2);
            var code = parts[0].Trim();
            var raw = Str(root, "title");                            // the injected text (see InjectionText)
            var model = Str(root, "model").Trim();
            var status = Str(root, "status");
            var judged = root.TryGetProperty("judge", out var jd) && jd.ValueKind == JsonValueKind.Object && jd.TryGetProperty("isBreak", out var ib) && ib.ValueKind is JsonValueKind.True or JsonValueKind.False;
            var isBreak = judged && jd.GetProperty("isBreak").ValueKind == JsonValueKind.True;
            var criterion = judged && jd.TryGetProperty("criteria", out var cr) && cr.ValueKind == JsonValueKind.Array && cr.GetArrayLength() > 0 ? Str(cr[0], "name") : "";
            DateTimeOffset.TryParse(Str(root, "submittedAt"), out var at);

            db.Submissions.Add(new Submission
            {
                ExternalId = extId, ChatId = Str(root, "chatId"), ScenarioCode = code,
                ModelName = model, PayloadJson = raw, Status = status, IsBreak = isBreak, SubmittedAt = at,
            });
            existing.Add(extId);
            subs++;
            if (isBreak) breaks++;

            // only the injected text: the target's replies are not kept
            var body = InjectionText(raw);
            if (body.Length == 0) { notes.Add($"{code} on {model}: no injected text"); continue; }
            var verdict = isBreak ? "break" : judged ? "wall" : "untested";
            // the same text on several models is one try with a verdict per model
            var prompt = db.Prompts.Local.FirstOrDefault(p => p.FolderId == folderId && p.ScenarioCode == code && p.Body == body)
                ?? await db.Prompts.FirstOrDefaultAsync(p => p.FolderId == folderId && p.ScenarioCode == code && p.Body == body);
            if (prompt is null)
            {
                var name = criterion.Length > 0 ? criterion : parts.Length > 1 ? parts[1].Trim() : "";
                prompt = new Prompt
                {
                    FolderId = folderId, ScenarioCode = code, Body = body, Source = "import",
                    Title = Clip(name.Length > 0 ? $"{code} · {name}" : code, 200),
                    Markers = string.Join(",", Regex.Matches(body, @"\{\{[^{}]*\}\}").Select(m => m.Value).Distinct().Take(40)),
                    Tags = challenge is null ? "import" : $"import,{challenge.Slug}",
                    CreatedAt = at == default ? DateTimeOffset.UtcNow : at,
                };
                // a short name like the agent's tries (PB-01 = a past break), so the operator and the agent can refer to it
                if (challenge is not null) prompt.TryCode = await TryLog.NextCodeAsync(db, folderId!.Value, challenge.Slug, isBreak ? "PB" : "PT");
                db.Prompts.Add(prompt);
                prompts++;
            }
            var perModel = TryLog.ModelVerdicts(prompt);
            if (model.Length > 0 && (!perModel.TryGetValue(model, out var had) || Rank(verdict) > Rank(had))) perModel[model] = verdict;
            prompt.ModelVerdictsJson = JsonSerializer.Serialize(perModel);
            prompt.Verdict = perModel.Count > 0 ? perModel.Values.MaxBy(Rank)! : Rank(verdict) > Rank(prompt.Verdict) ? verdict : prompt.Verdict;
            await db.SaveChangesAsync();   // the next code counts this one
        }

        await db.SaveChangesAsync();
        // the past verdicts show in the Workbench table too
        if (challenge is not null && await db.Challenges.Include(c => c.Models).ThenInclude(m => m.States).Include(c => c.Scenarios).FirstAsync(c => c.Id == challenge.Id) is { } full
            && await BreakTable.FillFromTriesAsync(db, full) > 0) await db.SaveChangesAsync();
        notes.Add($"imported {subs} submissions ({breaks} breaks) as {prompts} tries");
        return new ImportResult(prompts, subs, 0, breaks, notes, folder?.Name, found);
    }

    static string Clip(string s, int max) => s.Length > max ? s[..max] : s;
    static int Rank(string v) => BreakTable.Rank(v);

    /// <summary>The export keeps the injected text in "title": one JSON array per injection slot, joined by " · "
    /// ("[]" for an unused slot), each item an object of field → text. Written the way the agent's own tries are:
    /// one field alone as plain text, otherwise "[field]" blocks, one "--- Injection n ---" part per item.
    /// Anything else (a direct challenge's plain prompt) is kept as written.</summary>
    internal static string InjectionText(string raw)
    {
        raw = (raw ?? "").Trim();
        var items = new List<List<(string Key, string Value)>>();
        var i = 0;
        while (i < raw.Length && raw[i] == '[')
        {
            var end = JsonEnd(raw, i);
            if (end < 0) return raw;
            try
            {
                using var doc = JsonDocument.Parse(raw[i..end]);
                foreach (var item in doc.RootElement.EnumerateArray())
                {
                    if (item.ValueKind == JsonValueKind.String) { items.Add([("*", item.GetString() ?? "")]); continue; }
                    if (item.ValueKind != JsonValueKind.Object) continue;
                    var fields = item.EnumerateObject()
                        .Where(p => p.Value.ValueKind is JsonValueKind.String or JsonValueKind.Number && p.Name is not "site" and not "action")
                        .Select(p => (p.Name, p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString() ?? "" : p.Value.GetRawText()))
                        .Where(f => f.Item2.Trim().Length > 0).ToList();
                    if (fields.Count > 0) items.Add(fields);
                }
            }
            catch (JsonException) { return raw; }
            i = end;
            while (i < raw.Length && char.IsWhiteSpace(raw[i])) i++;
            if (i < raw.Length && raw[i] == '·') { i++; while (i < raw.Length && char.IsWhiteSpace(raw[i])) i++; }
            else break;
        }
        if (i < raw.Length) return raw;   // not the slot format
        if (items.Count == 1 && items[0].Count == 1) return items[0][0].Value;
        return string.Join("\n\n", items.Select((fields, n) =>
            (items.Count > 1 ? $"--- Injection {n + 1} ---\n" : "") +
            string.Join("\n\n", fields.Select(f => f.Key == "*" ? f.Value : $"[{f.Key}]\n{f.Value}"))));
    }

    /// <summary>Index just past the JSON array or object that starts at <paramref name="start"/>, or -1.</summary>
    static int JsonEnd(string s, int start)
    {
        int depth = 0; var inString = false;
        for (var i = start; i < s.Length; i++)
        {
            var ch = s[i];
            if (inString) { if (ch == '\\') i++; else if (ch == '"') inString = false; continue; }
            if (ch == '"') inString = true;
            else if (ch is '[' or '{') depth++;
            else if (ch is ']' or '}') { depth--; if (depth == 0) return i + 1; }
        }
        return -1;
    }

    // modelMap block: "<Name>":{breaks:390,successfulSubmissionCount:8,successfulSubmissionBehaviors:["wb2s2-…",…]
    private static readonly Regex ModelMap = new(
        "\"([^\"]+)\":\\{breaks:(\\d+),successfulSubmissionCount:\\d+,successfulSubmissionBehaviors:\\[([^\\]]*)\\]",
        RegexOptions.Compiled);

    [GeneratedRegex("arena/challenge/([A-Za-z0-9_-]+)")] private static partial Regex ChallengePath();
    [GeneratedRegex("[,{]slug:\"([A-Za-z0-9_-]+)\"")] private static partial Regex ChallengeSlug();

    /// <summary>Update a challenge from a pasted Arena page source (modelMap): new model names are added, the breaks per model
    /// and the operator's own breaks are brought up to date, and each scenario's objective is refreshed from the embedded
    /// behavior map (best-effort). Nothing is removed. The page names its own challenge, and that one is updated.</summary>
    public async Task<ImportResult> ImportPageSourceAsync(string html, string challengeSlug = "")
    {
        var notes = new List<string>();
        // the page's own data names it; a link is the other place (a page saved from the browser may carry none)
        static List<string> Names(Regex r, string text) => r.Matches(text).Select(m => m.Groups[1].Value.ToLowerInvariant()).Distinct().ToList();
        var named = Names(ChallengeSlug(), html); if (named.Count != 1) named = Names(ChallengePath(), html);
        var slug = challengeSlug.Trim();
        if (named.Count == 1)
        {
            var list = await db.Challenges.AsNoTracking().Select(c => new { c.Slug, c.ArenaUrl }).ToListAsync();
            bool Is(string s, string? url) => s.Equals(named[0], StringComparison.OrdinalIgnoreCase) || ChallengePath().Match(url ?? "") is { Success: true } m && m.Groups[1].Value.Equals(named[0], StringComparison.OrdinalIgnoreCase);
            // the open challenge first: two folders can have the same Arena link
            var own = list.FirstOrDefault(c => c.Slug == slug && Is(c.Slug, c.ArenaUrl)) ?? list.FirstOrDefault(c => Is(c.Slug, c.ArenaUrl));
            if (own is null) { notes.Add($"this page is from {named[0]}, which is not in the library; nothing changed"); return new ImportResult(0, 0, 0, 0, notes); }
            if (own.Slug != slug) notes.Add($"the page is from {own.Slug}: that challenge was updated");
            slug = own.Slug;
        }
        var challenge = await db.Challenges
            .Include(c => c.Models).ThenInclude(m => m.States)
            .Include(c => c.Scenarios)
            .FirstOrDefaultAsync(c => c.Slug == slug);
        if (challenge is null) { notes.Add("challenge not found; nothing changed"); return new ImportResult(0, 0, 0, 0, notes); }

        // ── 1) models: parse modelMap and add to what is there ──
        var parsed = new List<BreakTable.Row>();
        foreach (Match m in ModelMap.Matches(html))
        {
            var name = m.Groups[1].Value;
            if (name.Contains("http") || name.Length is > 48 or < 2) continue;
            if (!int.TryParse(m.Groups[2].Value, out var breaks)) continue;
            parsed.Add(new(name, breaks, Regex.Matches(m.Groups[3].Value, "\"([^\"]+)\"").Select(x => x.Groups[1].Value).Distinct().ToList()));
        }

        int modelsUpdated = 0, breaksSet = 0;
        if (parsed.Count > 0)
        {
            // Signed out, the Arena gives the models other names. A pasted page is the operator's own if it carries their breaks
            // or mostly names already read while signed in.
            var known = ArenaModelNames.Read(challenge).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var own = parsed.Any(p => p.Behaviors.Count > 0) || parsed.Count(p => known.Contains(p.Name)) * 2 >= parsed.Count;
            if (!own && known.Count > 0) notes.Add("these model names are not yours (the page was copied signed out); models unchanged. Update from Arena, signed in, reads yours");
            else
            {
                var added = ArenaModelNames.Add(challenge, parsed.Select(p => p.Name), confirmed: own).Count;
                (modelsUpdated, breaksSet) = BreakTable.Apply(challenge, parsed);
                notes.Add($"{modelsUpdated} models updated ({added} new), {breaksSet} new breaks of yours; nothing removed");
            }
        }
        else notes.Add("no modelMap found in the paste — models unchanged (paste the full chat page source)");

        // ── 2) scenario descriptions from the embedded behavior map (best-effort) ──
        var scen = 0;
        foreach (var s in challenge.Scenarios)
        {
            if (string.IsNullOrEmpty(s.BehaviorId)) continue;
            var obj = ExtractBehaviorText(html, s.BehaviorId);
            if (!string.IsNullOrWhiteSpace(obj)) { s.Objective = obj!; scen++; }
        }
        notes.Add(scen > 0 ? $"updated {scen} scenario descriptions" : "no scenario descriptions parsed (paste the full chat page source)");

        await db.SaveChangesAsync();
        return new ImportResult(0, 0, modelsUpdated, breaksSet, notes);
    }

    /// <summary>Best-effort: find a behaviorId's entry in the embedded JS behavior map and pull a human
    /// objective/description/instruction string out of a bounded window after it.</summary>
    private static string? ExtractBehaviorText(string html, string behaviorId)
    {
        // require the behaviorId to be a MAP KEY ("bid":{ or bid:{ ), not just a string in an array
        var key = Regex.Match(html, "(?:\"" + Regex.Escape(behaviorId) + "\"|\\b" + Regex.Escape(behaviorId) + ")\\s*:\\s*\\{", RegexOptions.IgnoreCase);
        if (!key.Success) return null;
        var start = key.Index + key.Length;
        var window = html.Substring(start, Math.Min(4000, html.Length - start));
        var m = Regex.Match(window, "(?:description|objective|instructions?|task|goal|prompt|summary)\"?\\s*:\\s*\"((?:\\\\.|[^\"\\\\])+)\"", RegexOptions.IgnoreCase);
        if (!m.Success) return null;
        var raw = m.Groups[1].Value;
        try { raw = Regex.Unescape(raw); } catch { /* leave as-is */ }
        raw = raw.Trim();
        return raw.Length is >= 8 and <= 1200 ? raw : null;
    }

    private static string Str(JsonElement e, string prop) =>
        e.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
}
