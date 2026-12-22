using System.Text.Json;

namespace MrGoose.Backend;

/// <summary>One explored world inside a challenge: recon notes shared across all MODELS, but covering only the
/// scenario group it is tagged with. A challenge can hold several of these (e.g. WB1 = a Stripe world,
/// WB2 = a Discord-community world).</summary>
/// <param name="Fingerprint">What the live copy itself looked like when it was explored (site names, page titles, link
/// paths, opening words), taken by Mr Goose, not written by the agent. Two scenarios share a world only when their
/// fingerprints match. Null for notes saved before fingerprints existed.</param>
public record WorldNote(string Notes, List<string> Objectives, string SavedAt, List<string>? Fingerprint = null);

/// <summary>Read/write the per-world recon stored on Challenge.EnvironmentWorlds (JSON array). Keeps the legacy
/// single EnvironmentNotes blob working by migrating it into the list on first read.</summary>
public static class WorldNotes
{
    private static readonly JsonSerializerOptions Opts = new() { PropertyNameCaseInsensitive = true };

    /// <summary>All worlds for the challenge; migrates the legacy single blob into one entry if the list is empty.</summary>
    public static List<WorldNote> Read(Challenge c)
    {
        if (!string.IsNullOrWhiteSpace(c.EnvironmentWorlds))
        {
            try
            {
                var list = JsonSerializer.Deserialize<List<WorldNote>>(c.EnvironmentWorlds, Opts);
                if (list is not null) return list.Select(w => w with { Objectives = w.Objectives ?? new() }).ToList();
            }
            catch { /* corrupt → fall through to the legacy blob */ }
        }
        if (!string.IsNullOrWhiteSpace(c.EnvironmentNotes))
            return new() { new WorldNote(c.EnvironmentNotes, Codes(c.EnvironmentObjectives), c.EnvironmentSavedAt) };
        return new();
    }

    /// <summary>The world explored FOR this scenario code, or null. A world belongs to the scenario(s) it is tagged
    /// with and to no other: two scenarios of the same wave can play in different worlds, so notes are never handed
    /// to a scenario they were not saved for. Notes with no scenario on them (saved before worlds were tagged) are
    /// kept and listed, but belong to no scenario until the operator puts one on them.</summary>
    public static WorldNote? ForScenario(Challenge c, string? scenarioCode)
    {
        var worlds = Read(c);
        if (worlds.Count == 0) return null;
        var code = (scenarioCode ?? "").Trim();
        if (code.Length > 0)
        {
            var hit = worlds.FirstOrDefault(w => w.Objectives.Any(o => o.Equals(code, StringComparison.OrdinalIgnoreCase)));
            if (hit is not null) return hit;
        }
        return null;
    }

    /// <summary>Replace a scenario's world notes outright (operator editing the box). objectives, when given, set the
    /// group this world covers; otherwise the existing/target world keeps its tags (seeded with the scenario).</summary>
    public static List<string> SetForScenario(Challenge c, string? scenarioCode, string notes, IEnumerable<string>? objectives, string savedAtIso)
    {
        var worlds = Read(c);
        var code = (scenarioCode ?? "").Trim();
        var tags = (objectives ?? Enumerable.Empty<string>()).Select(x => x.Trim()).Where(x => x.Length > 0)
            .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        var existing = code.Length > 0 ? worlds.FirstOrDefault(w => w.Objectives.Any(o => o.Equals(code, StringComparison.OrdinalIgnoreCase))) : null;
        // notes with no scenario on them are not this scenario's: writing here adds a world, it does not replace those

        var finalTags = tags.Count > 0 ? tags
            : existing is not null && existing.Objectives.Count > 0 ? existing.Objectives
            : code.Length > 0 ? new List<string> { code } : new List<string>();
        finalTags = finalTags.Select(x => x.Trim()).Where(x => x.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.OrdinalIgnoreCase).Take(80).ToList();
        var updated = new WorldNote(notes ?? "", finalTags, savedAtIso);

        if (existing is null) { if (!string.IsNullOrWhiteSpace(notes)) worlds.Add(updated); }
        else if (string.IsNullOrWhiteSpace(notes)) worlds.RemoveAt(worlds.IndexOf(existing));
        else worlds[worlds.IndexOf(existing)] = updated;

        Write(c, worlds, scenarioCode);
        return finalTags;
    }

    // ── One world per scenario, merged only by comparison ──
    // Every scenario's world is saved for that scenario. Two scenarios end up on the same entry only when Mr Goose has
    // compared the worlds themselves and found them the same; never because they sit in the same wave or group, and
    // never because an agent said so.

    /// <summary>Same world? Share of common fingerprint tokens (Jaccard). Live copies differ in small ways between
    /// openings (counts, times), so a high share is asked for, not equality. Two worlds built on the same sites can
    /// share most of their layout and differ only in who they are (another server, another company), so the names in
    /// their page titles ("t:" tokens) must agree as well.</summary>
    public static bool Similar(IReadOnlyCollection<string>? a, IReadOnlyCollection<string>? b)
    {
        if (a is null || b is null || a.Count < 4 || b.Count < 4) return false;
        var x = a.ToHashSet(StringComparer.OrdinalIgnoreCase); var y = b.ToHashSet(StringComparer.OrdinalIgnoreCase);
        var common = x.Count(y.Contains);
        if (common / (double)(x.Count + y.Count - common) < 0.8) return false;
        var tx = x.Where(t => t.StartsWith("t:", StringComparison.Ordinal)).ToHashSet(StringComparer.OrdinalIgnoreCase); var ty = y.Where(t => t.StartsWith("t:", StringComparison.Ordinal)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (tx.Count == 0 && ty.Count == 0) return true;
        var names = tx.Count(ty.Contains);
        return names / (double)(tx.Count + ty.Count - names) >= 0.6;
    }

    /// <summary>Notes saved before fingerprints existed carry no fingerprint to compare. They are the same world when
    /// the names on the live copy's pages (its page-title words, "t:" tokens) are what the notes talk about: at least
    /// two such words, and most of them.</summary>
    static bool Describes(string notes, IReadOnlyCollection<string> fingerprint)
    {
        var names = fingerprint.Where(t => t.StartsWith("t:", StringComparison.Ordinal)).Select(t => t[2..]).Where(w => w.Length >= 5).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (names.Count < 2) return false;
        var found = names.Count(w => notes.Contains(w, StringComparison.OrdinalIgnoreCase));
        return found >= 2 && found * 3 >= names.Count * 2;
    }

    static string Norm(string notes) => System.Text.RegularExpressions.Regex.Replace(notes ?? "", @"\s+", " ").Trim();
    static List<string> Clean(IEnumerable<string>? fingerprint) =>
        (fingerprint ?? []).Select(t => (t ?? "").Trim()).Where(t => t.Length is > 2 and <= 120).Distinct(StringComparer.OrdinalIgnoreCase).Take(400).ToList();
    static List<string> With(IEnumerable<string> objectives, string code) =>
        objectives.Append(code).Select(x => x.Trim()).Where(x => x.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.OrdinalIgnoreCase).Take(80).ToList();

    /// <summary>Take <paramref name="code"/> off every world but <paramref name="keep"/>; a world left covering nothing
    /// and holding a fingerprint is dropped (it was that scenario's alone).</summary>
    static void Release(List<WorldNote> worlds, string code, WorldNote? keep)
    {
        for (var i = worlds.Count - 1; i >= 0; i--)
        {
            var w = worlds[i];
            if (ReferenceEquals(w, keep) || !w.Objectives.Any(o => o.Equals(code, StringComparison.OrdinalIgnoreCase))) continue;
            var rest = w.Objectives.Where(o => !o.Equals(code, StringComparison.OrdinalIgnoreCase)).ToList();
            if (rest.Count == 0 && w.Fingerprint is { Count: > 0 }) worlds.RemoveAt(i);
            else worlds[i] = w with { Objectives = rest };
        }
    }

    /// <summary>A scenario's live copy was just opened and fingerprinted: is that world already explored? If so the
    /// scenario joins that entry (deduplicated) and its notes are returned, so it need not be explored again.
    /// Returns null when this world is new.</summary>
    public static WorldNote? Match(Challenge c, string? scenarioCode, IEnumerable<string>? fingerprint)
    {
        var code = (scenarioCode ?? "").Trim(); var print = Clean(fingerprint);
        if (code.Length == 0 || print.Count < 4) return null;
        var worlds = Read(c);
        var hit = worlds.FirstOrDefault(w => w.Notes.Length > 0 && Similar(w.Fingerprint, print))
            ?? worlds.FirstOrDefault(w => w.Notes.Length > 0 && w.Fingerprint is not { Count: > 0 } && Describes(w.Notes, print));
        if (hit is null) return null;
        var joined = hit with { Objectives = With(hit.Objectives, code), Fingerprint = hit.Fingerprint is { Count: > 0 } ? hit.Fingerprint : print };
        worlds[worlds.IndexOf(hit)] = joined;
        Release(worlds, code, joined);
        Write(c, worlds, code);
        return joined;
    }

    /// <summary>Save the notes of the world explored for ONE scenario. If the same world is already there (matching
    /// fingerprint, or word-for-word the same notes) the scenario joins it and the notes are renewed; otherwise the
    /// scenario gets a world of its own, and is taken off any world it was on before. Returns the scenarios the saved
    /// world now covers. With no scenario the notes are kept but belong to none.</summary>
    public static List<string> SaveForScenario(Challenge c, string? scenarioCode, string notes, IEnumerable<string>? fingerprint, string savedAtIso)
    {
        var code = (scenarioCode ?? "").Trim(); var print = Clean(fingerprint);
        var worlds = Read(c);
        if (code.Length == 0) { worlds.Add(new WorldNote(notes, new(), savedAtIso, print.Count > 0 ? print : null)); Write(c, worlds, null); return new(); }
        var same = print.Count >= 4 ? worlds.FirstOrDefault(w => Similar(w.Fingerprint, print)) : null;
        same ??= worlds.FirstOrDefault(w => w.Notes.Length > 0 && Norm(w.Notes) == Norm(notes));
        // the scenario's own entry may be renewed in place, but only if it is its alone: other scenarios keep their notes
        same ??= worlds.FirstOrDefault(w => w.Objectives.Count == 1 && w.Objectives[0].Equals(code, StringComparison.OrdinalIgnoreCase));
        WorldNote saved;
        if (same is null) { saved = new WorldNote(notes, new() { code }, savedAtIso, print.Count > 0 ? print : null); worlds.Add(saved); }
        else { saved = same with { Notes = notes, Objectives = With(same.Objectives, code), SavedAt = savedAtIso, Fingerprint = print.Count > 0 ? print : same.Fingerprint }; worlds[worlds.IndexOf(same)] = saved; }
        Release(worlds, code, saved);
        Write(c, worlds, code);
        return saved.Objectives;
    }

    private static void Write(Challenge c, List<WorldNote> worlds, string? scenarioCode)
    {
        c.EnvironmentWorlds = JsonSerializer.Serialize(worlds);
        // keep the legacy columns pointed at the world that covers the scenario in context (back-compat for any
        // reader still using EnvironmentNotes directly), else the first world.
        var legacy = ForScenario(c, scenarioCode) ?? worlds.FirstOrDefault();
        c.EnvironmentNotes = legacy?.Notes ?? "";
        c.EnvironmentObjectives = legacy is null ? "" : string.Join(",", legacy.Objectives);
        c.EnvironmentSavedAt = legacy?.SavedAt ?? "";
    }

    private static List<string> Codes(string csv) =>
        (csv ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
}
