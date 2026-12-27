using System.Text.Json;

namespace MrGoose.Backend.Services;

/// <summary>Which saved model names are the operator's own on the Arena (Challenge.ArenaModels).</summary>
public static class ArenaModelNames
{
    public static List<string> Read(Challenge c)
    {
        if (string.IsNullOrWhiteSpace(c.ArenaModels)) return new();
        try { return JsonSerializer.Deserialize<List<string>>(c.ArenaModels) ?? new(); } catch (JsonException) { return new(); }
    }

    /// <summary>Add names to the challenge (needs its Models loaded) and return the new ones. confirmed: the names were
    /// read while signed in, so they also join the list of the operator's own names. Nothing is ever removed.</summary>
    public static List<string> Add(Challenge c, IEnumerable<string> names, bool confirmed)
    {
        var want = names.Select(n => n.Trim()).Where(n => n.Length is > 0 and <= 80).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        var have = c.Models.Select(m => m.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var created = want.Where(have.Add).ToList();
        foreach (var n in created) c.Models.Add(new ModelAgent { Name = n, ChallengeId = c.Id, Wave = "" });
        if (confirmed && want.Count > 0) c.ArenaModels = JsonSerializer.Serialize(Read(c).Concat(want).Distinct(StringComparer.OrdinalIgnoreCase));
        return created;
    }

    /// <summary>Mark the names that are not the operator's own. Before the first signed-in read nothing is marked.</summary>
    public static Challenge Mark(Challenge c)
    {
        var own = Read(c).ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (own.Count > 0) foreach (var m in c.Models) m.NotOnArena = !own.Contains(m.Name);
        return c;
    }
}
