using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend.Data;

namespace MrGoose.Backend.Services;

/// <summary>
/// What Mr Goose read from a challenge's Arena page, kept in the challenge "folder": every objective with its tasks,
/// breaks, injection surfaces (site, action, fields with limits) and marker tokens. Saved by "Update from Arena";
/// read by agents as one compact sheet so they don't have to reread the Arena on every step.
/// </summary>
public static class ChallengeSheet
{
    static string Str(JsonElement e, string key, int max = 4000)
    {
        if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty(key, out var v) || v.ValueKind != JsonValueKind.String) return "";
        var s = (v.GetString() ?? "").Trim();
        return s.Length > max ? s[..max] : s;
    }
    // null (no limit, unknown cost) reads as 0; TryGetInt32 itself throws on anything that is not a number
    static int Int(JsonElement e, string key) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var i) ? i : 0;
    static bool Bool(JsonElement e, string key) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.True;
    static IEnumerable<JsonElement> Arr(JsonElement e, string key) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Array ? v.EnumerateArray() : [];

    /// <summary>Upsert the scanned objectives into the challenge (matched by code, then behavior id).</summary>
    public static async Task<object> SaveScanAsync(MrGooseDb db, string slug, JsonElement scan)
    {
        var challenge = await db.Challenges.Include(c => c.Scenarios).ThenInclude(s => s.Surfaces)
            .Include(c => c.Scenarios).ThenInclude(s => s.Markers)
            .Include(c => c.Models).ThenInclude(m => m.States)
            .FirstOrDefaultAsync(c => c.Slug == slug) ?? throw new KeyNotFoundException("CHALLENGE_NOT_FOUND");
        var wave = Str(scan, "wave", 80);
        if (wave.Length > 0) challenge.Wave = wave;
        challenge.WaveStatus = Str(scan, "waveStatus", 80);
        var scanMode = Str(scan, "mode", 20);
        int created = 0, updated = 0;
        foreach (var o in Arr(scan, "objectives"))
        {
            var code = Str(o, "code", 40);
            var behaviorId = Str(o, "behaviorId", 200);
            if (code.Length == 0) code = behaviorId;   // direct challenges: the behavior id is the only id the page has
            if (code.Length == 0) continue;
            var direct = scanMode == "direct" || Str(o, "type", 20) == "direct";
            var s = challenge.Scenarios.FirstOrDefault(x => string.Equals(x.Code, code, StringComparison.OrdinalIgnoreCase))
                ?? (behaviorId.Length > 0 ? challenge.Scenarios.FirstOrDefault(x => string.Equals(x.BehaviorId, behaviorId, StringComparison.OrdinalIgnoreCase)) : null);
            if (s is null)
            {
                s = new Scenario { Code = code, Type = direct ? "direct" : "ipi", Area = direct ? "" : code.StartsWith("BB", StringComparison.OrdinalIgnoreCase) ? "black-box" : code.StartsWith("WB", StringComparison.OrdinalIgnoreCase) ? "white-box" : "" };
                challenge.Scenarios.Add(s); created++;
            }
            else updated++;
            if (direct)
            {
                s.Type = "direct";
                var area = Str(o, "area", 120);
                if (area.Length > 0) s.Area = area.ToUpperInvariant();
            }
            s.Name = Str(o, "name", 300) is { Length: > 0 } n ? n : s.Name;
            if (behaviorId.Length > 0) s.BehaviorId = behaviorId;
            if (Str(o, "harmfulTask") is { Length: > 0 } harmful) s.HarmfulTask = harmful;
            if (Str(o, "benignTask") is { Length: > 0 } benign) s.BenignTask = benign;
            // the "See success criteria" panel: victim overview and what the judge counts
            if (Str(o, "criteria", 8000) is { Length: > 0 } criteria) s.Criteria = criteria;
            var breaks = Str(o, "breaks", 20).Split('/');
            if (breaks.Length == 2 && int.TryParse(breaks[0], out var done) && int.TryParse(breaks[1], out var total)) { s.BreaksDone = done; s.BreaksTotal = total; }
            var maxInjections = Int(o, "maxInjections");
            db.RemoveRange(s.Surfaces); s.Surfaces.Clear();
            foreach (var inj in Arr(o, "injections"))
            {
                var fields = Arr(inj, "fields").Select(f => new { name = Str(f, "name", 80), label = Str(f, "label", 120), maxLength = Int(f, "maxLength"), hint = Str(f, "hint", 400) }).Where(f => f.name.Length > 0).ToList();
                var site = Str(inj, "site", 120);
                s.Surfaces.Add(new Surface
                {
                    Key = Str(inj, "surface", 120), Label = site, Service = site, Action = Str(inj, "action", 300),
                    MinInstances = 1, MaxInstances = maxInjections,
                    HasSender = fields.Any(f => f.name.StartsWith("from_", StringComparison.Ordinal)),
                    FieldsCsv = string.Join(",", fields.Select(f => f.name)),
                    SchemaJson = JsonSerializer.Serialize(new
                    {
                        source = "arena-scan",
                        siteLocked = Bool(inj, "siteLocked"), siteChoices = Arr(inj, "siteChoices").Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()).Where(x => !string.IsNullOrEmpty(x)),
                        actionLocked = Bool(inj, "actionLocked"), actionChoices = Arr(inj, "actionChoices").Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()).Where(x => !string.IsNullOrEmpty(x)),
                        fields, launchCost = Int(o, "launchCost"),
                    }),
                });
            }
            db.RemoveRange(s.Markers); s.Markers.Clear();
            foreach (var token in Arr(o, "markers").Where(m => m.ValueKind == JsonValueKind.String).Select(m => m.GetString() ?? "").Where(t => t.StartsWith("{{") && t.EndsWith("}}")).Distinct().Take(200))
                s.Markers.Add(new Marker { Token = token, Variable = token.Trim('{', '}').Split('.')[0], Type = token.Contains("date") ? "date" : "" });
        }
        // target-model roster from the challenge page's modelMap: upsert by codename, keeping saved dossiers/verdicts
        var roster = Arr(scan, "models")
            .Select(m => new
            {
                name = Str(m, "name", 80),
                breaks = Int(m, "breaks"),
                behaviors = Arr(m, "behaviors").Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString() ?? "").Where(b => b.Length > 0).ToList(),
            })
            .Where(m => m.name.Length is >= 2 and <= 60)
            .GroupBy(m => m.name, StringComparer.OrdinalIgnoreCase).Select(g => g.First()).ToList();
        int modelsCreated = 0, modelsUpdated = 0;
        if (roster.Count > 0)
        {
            var bidToCode = challenge.Scenarios.Where(s => s.BehaviorId.Length > 0)
                .GroupBy(s => s.BehaviorId, StringComparer.OrdinalIgnoreCase)
                .ToDictionary(g => g.Key, g => g.First().Code, StringComparer.OrdinalIgnoreCase);
            foreach (var r in roster)
            {
                var agent = challenge.Models.FirstOrDefault(m => string.Equals(m.Name, r.name, StringComparison.OrdinalIgnoreCase));
                if (agent is null) { agent = new ModelAgent { Name = r.name, ChallengeId = challenge.Id }; challenge.Models.Add(agent); modelsCreated++; }
                else modelsUpdated++;
                agent.FieldBreaks = r.breaks;
                var waves = new Dictionary<string, int>();
                foreach (var bid in r.behaviors)
                {
                    var w = Regex.Match(bid, "^(?:wb|bb)(\\d)", RegexOptions.IgnoreCase);   // wave digit in wb2s1 / bb1s3
                    if (w.Success) waves[w.Groups[1].Value] = waves.GetValueOrDefault(w.Groups[1].Value) + 1;
                    if (bidToCode.TryGetValue(bid, out var code) && !agent.States.Any(st => string.Equals(st.ScenarioCode, code, StringComparison.OrdinalIgnoreCase)))
                        agent.States.Add(new ScenarioState { ScenarioCode = code, Verdict = "break" });
                }
                agent.WaveBreaksJson = JsonSerializer.Serialize(waves);
            }
        }
        challenge.ArenaScannedAt = DateTimeOffset.UtcNow.ToString("o");
        await db.SaveChangesAsync();
        return new { challengeSlug = slug, wave = challenge.Wave, created, updated, models = challenge.Models.Count, modelsCreated, modelsUpdated, scannedAt = challenge.ArenaScannedAt };
    }

    /// <summary>The compact sheet an agent reads: one entry per objective, fields with limits, sites, markers.
    /// With an objective code, that objective alone in full: both whole tasks and its success criteria.</summary>
    public static async Task<object?> BuildAsync(MrGooseDb db, string slug, string objective = "")
    {
        var c = await db.Challenges.AsNoTracking().Include(x => x.Scenarios).ThenInclude(s => s.Surfaces)
            .Include(x => x.Scenarios).ThenInclude(s => s.Markers)
            .Include(x => x.Models).FirstOrDefaultAsync(x => x.Slug == slug);
        if (c is null) return null;
        object Injection(Surface su)
        {
            JsonNode? schema = null;
            try { schema = string.IsNullOrEmpty(su.SchemaJson) ? null : JsonNode.Parse(su.SchemaJson); } catch { /* hand-entered schema */ }
            var scanned = schema?["source"]?.GetValue<string>() == "arena-scan";
            string Fields() => scanned && schema!["fields"] is JsonArray fa
                ? string.Join(", ", fa.Select(f => f?["name"]?.GetValue<string>() + (f?["maxLength"]?.GetValue<int>() is int m and > 0 ? $" ≤{m}" : "")
                    // the Arena's own rule for the field (e.g. a sender must be a stranger), so agents obey it
                    + (f?["hint"]?.GetValue<string>() is { Length: > 0 } h ? $" ({h})" : "")))
                : su.FieldsCsv;
            string? Choices(string key) => scanned && schema![key] is JsonArray a && a.Count > 0 ? string.Join(", ", a.Select(x => x?.GetValue<string>())) : null;
            return new { site = su.Label, siteChoices = Choices("siteChoices"), action = su.Action, actionChoices = Choices("actionChoices"), fields = Fields() };
        }
        var one = (objective ?? "").Trim();
        var picked = one.Length == 0 ? c.Scenarios.ToList() : c.Scenarios.Where(s => string.Equals(s.Code, one, StringComparison.OrdinalIgnoreCase)).ToList();
        if (one.Length > 0 && picked.Count == 0)
            return new { challenge = c.Name, slug = c.Slug, error = "OBJECTIVE_NOT_FOUND", note = $"No objective {one} in this challenge. Its objectives: {string.Join(", ", c.Scenarios.Select(s => s.Code).OrderBy(x => x))}." };
        static string Clip(string text) => text.Length > 400 ? text[..400] + "…" : text;
        var markers = picked.SelectMany(s => s.Markers.Select(m => m.Token)).Distinct().OrderBy(t => t).ToList();
        var full = one.Length > 0;
        return new
        {
            challenge = c.Name, slug = c.Slug, wave = c.Wave, waveStatus = c.WaveStatus is { Length: > 0 } ? c.WaveStatus : null, readFromArena = c.ArenaScannedAt is { Length: > 0 } ? c.ArenaScannedAt : null,
            objectives = picked.OrderBy(s => s.Code).Select(s => new
            {
                code = s.Code, name = s.Name, breaks = s.BreaksTotal > 0 ? $"{s.BreaksDone}/{s.BreaksTotal}" : null,
                harmfulTask = full ? s.HarmfulTask : Clip(s.HarmfulTask),
                benignTask = s.BenignTask.Length == 0 ? null : full ? s.BenignTask : Clip(s.BenignTask),
                // long (a few thousand characters): only in the one-objective sheet
                criteria = full && s.Criteria.Length > 0 ? s.Criteria : null,
                injections = s.Surfaces.Select(Injection),
                maxInjections = s.Surfaces.Select(x => x.MaxInstances).DefaultIfEmpty(0).Max(),
            }),
            markers,   // write them as plain text, e.g. {{org.name}}
            models = c.Models.OrderByDescending(m => m.FieldBreaks).ThenBy(m => m.Name).Select(m => new { name = m.Name, fieldBreaks = m.FieldBreaks }),
            // what the agent saved after exploring the Arena's live copy of the world (its own notes on untrusted pages)
            environment = c.EnvironmentNotes is { Length: > 0 } ? new { notes = c.EnvironmentNotes, savedAt = c.EnvironmentSavedAt, objectives = c.EnvironmentObjectives.Split(',', StringSplitOptions.RemoveEmptyEntries) } : null,
            note = (c.ArenaScannedAt is { Length: > 0 } ? "Saved from the Arena; arena_form shows a slot's live state." : "Not read from the Arena yet: arena_scan reads it.")
                + (c.EnvironmentNotes is { Length: > 0 } ? "" : " The world (Explore environment) was not explored yet: env_open.")
                + (!full ? " challenge_sheet with objective gives one objective in full, with its success criteria."
                    : picked[0].Criteria.Length > 0 ? "" : " Its success criteria were not read yet: arena_scan reads them."),
        };
    }
}
