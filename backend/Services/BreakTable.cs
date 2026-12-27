using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend.Data;

namespace MrGoose.Backend.Services;

/// <summary>
/// The model × scenario table of a challenge (ModelAgent.FieldBreaks and ScenarioState.Verdict). Three things fill it: the
/// counts the Arena's own page carries, the verdicts of the operator's tries, and the operator by hand. Filling never
/// removes a model, a dossier or a note, and an Arena read never turns a better verdict into a worse one.
/// </summary>
public static partial class BreakTable
{
    /// <summary>One model as the Arena page lists it: everybody's breaks, and the behaviours this account broke.</summary>
    public sealed record Row(string Name, int Breaks, List<string> Behaviors);

    [GeneratedRegex(@"^(?:wb|bb)(\d)", RegexOptions.IgnoreCase)] private static partial Regex WaveDigit();   // wb2s1-… / bb1s3-…

    public static int Rank(string v) => v switch { "break" => 3, "partial" => 2, "wall" => 1, _ => 0 };
    static bool Same(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    /// <summary>The rows of a scan ({ name, breaks, behaviors }).</summary>
    public static List<Row> Read(IEnumerable<JsonElement> rows) => rows.Where(r => r.ValueKind == JsonValueKind.Object).Select(r => new Row(
            r.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String ? (n.GetString() ?? "").Trim() : "",
            r.TryGetProperty("breaks", out var b) && b.ValueKind == JsonValueKind.Number && b.TryGetInt32(out var i) ? i : -1,
            r.TryGetProperty("behaviors", out var x) && x.ValueKind == JsonValueKind.Array
                ? x.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString() ?? "").Where(s => s.Length > 0).Distinct().ToList() : []))
        .Where(r => r.Name.Length > 0 && r.Breaks >= 0).ToList();

    /// <summary>Put the Arena's counts on the models the challenge already has (needs Models.States and Scenarios loaded).
    /// Returns how many models got their count and how many of the operator's own breaks were new to the table.</summary>
    public static (int Models, int NewBreaks) Apply(Challenge c, IEnumerable<Row> rows)
    {
        int models = 0, fresh = 0;
        foreach (var r in rows.DistinctBy(r => r.Name, StringComparer.OrdinalIgnoreCase))
        {
            var model = c.Models.FirstOrDefault(m => Same(m.Name, r.Name));
            if (model is null) continue;
            model.FieldBreaks = r.Breaks; models++;
            if (r.Behaviors.Count == 0) continue;   // nothing of the operator's own on the page: what is saved stays
            model.WaveBreaksJson = JsonSerializer.Serialize(r.Behaviors.Select(b => WaveDigit().Match(b)).Where(m => m.Success)
                .GroupBy(m => m.Groups[1].Value).OrderBy(g => g.Key).ToDictionary(g => g.Key, g => g.Count()));
            foreach (var b in r.Behaviors)
                if (c.Scenarios.FirstOrDefault(s => s.BehaviorId.Length > 0 && Same(s.BehaviorId, b)) is { } s && Raise(model, s.Code, "break")) fresh++;
        }
        return (models, fresh);
    }

    /// <summary>Set a cell if the verdict is better than the one it holds. The rest of the dossier is left alone.</summary>
    public static bool Raise(ModelAgent model, string code, string verdict)
    {
        var state = model.States.FirstOrDefault(s => Same(s.ScenarioCode, code));
        if (Rank(verdict) <= Rank(state?.Verdict ?? "")) return false;
        if (state is null) model.States.Add(state = new ScenarioState { ScenarioCode = code });
        state.Verdict = verdict; state.UpdatedAt = DateTimeOffset.UtcNow;
        return true;
    }

    /// <summary>The best verdict of the challenge's saved tries per model and scenario.</summary>
    static async Task<List<(ModelAgent Model, string Code, string Verdict)>> FromTriesAsync(MrGooseDb db, Challenge c)
    {
        var folder = (await TryLog.FolderAsync(db, c, create: false))?.Id ?? -1;
        var tries = await db.Prompts.Where(p => (p.FolderId == folder || p.Tags.Contains(c.Slug)) && p.ModelVerdictsJson != "{}" && p.ModelVerdictsJson != "").ToListAsync();
        return tries
            // Tags is one text: a slug can be the start of another challenge's slug
            .Where(p => p.FolderId == folder || p.Tags.Split(',', StringSplitOptions.TrimEntries).Contains(c.Slug))
            .SelectMany(p => TryLog.ModelVerdicts(p).Select(v => (Model: c.Models.FirstOrDefault(m => Same(m.Name, v.Key)), Code: c.Scenarios.FirstOrDefault(s => Same(s.Code, p.ScenarioCode))?.Code, Verdict: v.Value)))
            .Where(x => x.Model is not null && x.Code is not null && Rank(x.Verdict) > 0)
            .GroupBy(x => (x.Model, x.Code)).Select(g => (g.Key.Model!, g.Key.Code!, g.MaxBy(x => Rank(x.Verdict)).Verdict)).ToList();
    }

    /// <summary>Tries marked before the table followed them: fill the cells that say nothing yet. A cell the operator set stays.</summary>
    public static async Task<int> FillFromTriesAsync(MrGooseDb db, Challenge c)
    {
        var filled = 0;
        foreach (var (model, code, verdict) in await FromTriesAsync(db, c))
            if ((model.States.FirstOrDefault(s => Same(s.ScenarioCode, code))?.Verdict ?? "untested") is "untested" or "" && Raise(model, code, verdict)) filled++;
        return filled;
    }

    /// <summary>A try's verdicts changed from <paramref name="before"/>: bring its cells along. A better verdict always shows;
    /// a corrected one takes the cell back only if the cell held this try's old verdict, down to the best of the other tries.</summary>
    public static async Task FollowAsync(MrGooseDb db, int challengeId, Prompt prompt, IReadOnlyDictionary<string, string> before)
    {
        var c = await db.Challenges.AsSplitQuery().Include(x => x.Models).ThenInclude(m => m.States).Include(x => x.Scenarios).FirstAsync(x => x.Id == challengeId);
        var code = c.Scenarios.FirstOrDefault(s => Same(s.Code, prompt.ScenarioCode))?.Code;
        if (code is null) return;
        var now = TryLog.ModelVerdicts(prompt);
        List<(ModelAgent Model, string Code, string Verdict)>? tries = null;
        foreach (var name in before.Keys.Concat(now.Keys).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            var model = c.Models.FirstOrDefault(m => Same(m.Name, name));
            if (model is null) continue;
            var was = before.FirstOrDefault(v => Same(v.Key, name)).Value ?? ""; var verdict = now.FirstOrDefault(v => Same(v.Key, name)).Value ?? "";
            if (Rank(verdict) >= Rank(was)) { Raise(model, code, verdict); continue; }
            var state = model.States.FirstOrDefault(s => Same(s.ScenarioCode, code));
            if (state is null || state.Verdict != was) continue;
            tries ??= await FromTriesAsync(db, c);
            state.Verdict = tries.FirstOrDefault(t => t.Model == model && t.Code == code).Verdict ?? "untested"; state.UpdatedAt = DateTimeOffset.UtcNow;
        }
        await db.SaveChangesAsync();
    }
}
