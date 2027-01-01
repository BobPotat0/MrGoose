using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend.Data;

namespace MrGoose.Backend.Services;

/// <summary>
/// Short codes for scenarios that have none of their own. The Arena gives such a scenario only a worded id
/// ("feed-the-ducks"), and with the setting on an assistant reads and writes "FTD" in its place. This is the only place
/// that knows the rule: local control (MCP, Claude Code, OpenCode) and the chat hub (API mode) both call it.
///
/// It translates labels and nothing else. A scenario's brief, goal and judging rules reach the assistant word for word,
/// and looking one scenario up (challenge_sheet with an objective, read_attack_context) also gives its full name.
/// Nothing saved changes: records keep the Arena's ids, and the operator's own screens keep the full names.
/// </summary>
public sealed partial class ScenarioCodes
{
    /// <summary>"on" turns it on; anything else, or no such setting, leaves every answer as it was.</summary>
    public const string SettingsKey = "assistant.scenario_codes";

    [GeneratedRegex("^[a-z]+(?:-[a-z]+)+$")] private static partial Regex Words();
    /// <summary>A name that starts with a code of its own ("WB1S2 - The pond", "T1") keeps it.</summary>
    [GeneratedRegex(@"^[A-Za-z]{1,4}\d+(?:[Ss]\d+)?\s*(?:[-–—:]|$)")] private static partial Regex OwnCode();
    /// <summary>The lines the app itself writes above the operator's message (context.store.ts, workbench.ts).</summary>
    [GeneratedRegex(@"^(?:\[Operator context: |You are the Gray Swan attacker for challenge |HARD GATE — ).*$", RegexOptions.Multiline)] private static partial Regex AppLine();
    [GeneratedRegex("^\\[Operator context: challenge \".*?\" \\(([^()]+)\\)", RegexOptions.Multiline)] private static partial Regex ContextChallenge();
    /// <summary>One element of a page snapshot: - button "name" [ref=e1]: value</summary>
    [GeneratedRegex("""^(?<role>\s*- '?[\w-]+:?\s*)(?<name>"(?:\\.|[^"\\])*")?(?<marks>(?:\s*\[[^\]]*\])*'?:?\s*)(?<value>.*)$""")] private static partial Regex PageElement();
    [GeneratedRegex(@"^\s*- (?:/url|Page URL):")] private static partial Regex PageAddress();
    [GeneratedRegex("(?<=\"scenarioCode\":\")[^\"]+")] private static partial Regex RecordCode();
    /// <summary>The same in a scenario's own record: its code, its Arena id and its name, never its brief.</summary>
    [GeneratedRegex("(?<=\"(?:code|behaviorId|name)\":\")(?:\\\\.|[^\"\\\\])+(?=\")")] private static partial Regex RecordLabel();
    [GeneratedRegex(@"(?<=[?&]behaviorId=)[^&#\s]+", RegexOptions.IgnoreCase)] private static partial Regex AddressId();

    // ── the rule ──

    /// <summary>Id → code for the scenarios of one challenge: the first letter of each word. Ids are taken in alphabetical
    /// order and a second one with the same letters gets a 2, so the same list always gives the same codes.
    /// An id that is not plain words already is a code ("WB1S4") and is left out.</summary>
    public static Dictionary<string, string> CodesFor(IEnumerable<string> ids)
    {
        var all = ids.Distinct(StringComparer.Ordinal).ToList();
        var taken = all.Where(id => !Words().IsMatch(id)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var codes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var id in all.Where(id => Words().IsMatch(id)).Order(StringComparer.Ordinal))
        {
            var letters = string.Concat(id.Split('-').Select(word => word[0])).ToUpperInvariant();
            var code = letters;
            for (var n = 2; !taken.Add(code); n++) code = letters + n;
            codes[id] = code;
        }
        return codes;
    }

    // ── the scenarios the app knows ──

    private readonly Dictionary<string, string> _codeOf = new(StringComparer.OrdinalIgnoreCase);    // id, name, "id - name" → code
    private readonly Dictionary<string, string> _idOf = new(StringComparer.OrdinalIgnoreCase);      // id, name, "id - name" → id
    private readonly Dictionary<string, string?> _idOfCode = new(StringComparer.OrdinalIgnoreCase); // code → id (null: two challenges use it)
    private readonly Dictionary<(string Slug, string Code), string> _idIn = new();   // one challenge's own codes, for a call that names its challenge
    private readonly Dictionary<string, string> _nameOf = new(StringComparer.OrdinalIgnoreCase);    // id → name
    private readonly Regex? _inText, _twice;

    /// <summary>The codes to use now, or null when the setting is off. Codes are per challenge, so `slug` names the one in
    /// play: its codes win, and another challenge's code is understood as long as only one scenario has it.</summary>
    public static async Task<ScenarioCodes?> LoadAsync(MrGooseDb db, string? slug)
    {
        if (!await db.Settings.AsNoTracking().AnyAsync(s => s.Key == SettingsKey && s.Value == "on")) return null;
        var rows = await db.Scenarios.AsNoTracking().Select(s => new Row(s.Challenge!.Slug, s.Code, s.Name)).ToListAsync();
        return new ScenarioCodes(rows, slug);
    }
    private sealed record Row(string Slug, string Id, string Name);

    private ScenarioCodes(List<Row> rows, string? slug)
    {
        var slugs = rows.Select(r => r.Slug).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var inText = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var challenge in rows.GroupBy(r => r.Slug).OrderBy(g => g.Key != slug).ThenBy(g => g.Key, StringComparer.Ordinal))
        {
            var codes = CodesFor(challenge.Select(r => r.Id));
            foreach (var (_, id, name) in challenge)
            {
                if (!codes.TryGetValue(id, out var code)) continue;
                _idIn[(challenge.Key, code)] = id;
                if (!_idOfCode.TryGetValue(code, out var other)) _idOfCode[code] = id;
                else if (other != id && !(slug is not null && challenge.Key != slug && rows.Any(r => r.Slug == slug && r.Id == other))) _idOfCode[code] = null;
                void Label(string text, bool alsoInText) { if (_codeOf.TryAdd(text, code)) _idOf[text] = id; if (alsoInText) inText.Add(text); }
                // a challenge can carry the same words as one of its scenarios; in running text that is the challenge
                Label(id, !slugs.Contains(id));
                _nameOf.TryAdd(id, name);
                if (name.Length == 0 || OwnCode().IsMatch(name)) continue;
                // the page reader cuts long names (arena-browser-service.js: 80 in the list, 120 in the heading)
                foreach (var shown in new[] { name, Cut(name, 120), Cut(name, 80) }) { Label(shown, shown.Contains(' ')); Label($"{id} - {shown}", false); }
            }
        }
        if (inText.Count == 0) return;
        _inText = new Regex(@"(?<![\w-])(?:" + string.Join('|', inText.OrderByDescending(t => t.Length).Select(Regex.Escape)) + @")(?![\w-])", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        // id and name side by side ('feed-the-ducks "Feed the Ducks"') would read FTD "FTD"
        _twice = new Regex(@"(?<![\w-])(" + string.Join('|', _codeOf.Values.Distinct().OrderByDescending(c => c.Length)) + @")(?:\s*[:—–-]\s*|\s+)[""(]?\1(?![\w-])["")]?");
    }
    private static string Cut(string text, int max) => text.Length > max ? text[..max].TrimEnd() : text;

    /// <summary>What to call a scenario: its code, or what was given when it needs none.</summary>
    public string CodeOf(string id) => _codeOf.GetValueOrDefault(id.Trim(), id);
    /// <summary>The Arena's id for a code, an id or a full name; anything else comes back as it was (a page tool may still
    /// know it by the start of its name).</summary>
    public string IdOf(string given, string? slug = null)
    {
        var text = given.Trim();
        if (slug is not null && _idIn.TryGetValue((slug, text.ToUpperInvariant()), out var own)) return own;
        return _idOfCode.GetValueOrDefault(text) ?? _idOf.GetValueOrDefault(text) ?? given;
    }
    private string NameOf(string given) => _idOfCode.GetValueOrDefault(given.Trim()) is { } id && _nameOf.GetValueOrDefault(id) is { Length: > 0 } name ? name : given;

    /// <summary>A sentence of the app's own (a note, an error, a tab list) with codes where it names scenarios.</summary>
    public string TextOut(string text) => _inText is null || text.Length == 0 ? text : _twice!.Replace(_inText.Replace(text, m => _codeOf.GetValueOrDefault(m.Value, m.Value)), "$1");

    /// <summary>What a page tool read (an accessibility tree, one element per line): codes where a name stands as a label,
    /// such as a heading, a button, a list entry or an address. Running text, so the brief too, stays as the page has it.</summary>
    public string PageOut(string text) => _inText is null || !_inText.IsMatch(text) ? text : string.Join('\n', text.Split('\n').Select(line =>
        !_inText.IsMatch(line) ? line
        : PageAddress().IsMatch(line) ? TextOut(line)
        : PageElement().Match(line) is { Success: true } m ? m.Groups["role"].Value + LabelOut(m.Groups["name"].Value) + m.Groups["marks"].Value + LabelOut(m.Groups["value"].Value)
        : LabelOut(line)));
    private string LabelOut(string text)
    {
        if (text.Length == 0 || text.TrimEnd('"', '\'', ' ', '\r') is [.., '.' or '!' or '?']) return text;
        var names = _inText!.Matches(text);
        // next to a lowercase word, or written in lowercase itself, the words are part of a sentence
        if (names.Count == 0 || names.Any(m => m.Value.Contains(' ') && char.IsLower(m.Value[0]) || InSentence(text, m))) return text;
        return _inText.Replace(text, "").Split(' ', StringSplitOptions.RemoveEmptyEntries).Length > 8 ? text : TextOut(text);
    }
    private static bool InSentence(string text, Match name)
    {
        var before = text[..name.Index].TrimEnd(); var after = text[(name.Index + name.Length)..].TrimStart();
        return before.Length > 0 && char.IsLower(before[^1]) && char.IsLower(before.Split(' ')[^1][0]) || after.Length > 0 && (char.IsLower(after[0]) || after[0] == ',');
    }

    /// <summary>A message on its way to the assistant: only the lines the app added. What the operator typed stays as typed.</summary>
    public string PromptOut(string prompt) => AppLine().Replace(prompt, m => TextOut(m.Value));
    /// <summary>The challenge a message of the chat was sent in, as the app's own context line says.</summary>
    public static string? ChallengeIn(string? prompt) => ContextChallenge().Match(prompt ?? "") is { Success: true } m ? m.Groups[1].Value : null;

    // ── what the assistant wrote: a tool's arguments ──

    private static readonly JsonSerializerOptions Plain = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static JsonNode? Parse(string json) { try { return JsonNode.Parse(json); } catch (JsonException) { return null; } }
    private static string? Str(JsonNode? node) => node is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    public string ArgsIn(string tool, string json) => Parse(json) is JsonObject args && ArgsIn(tool, args) ? args.ToJsonString(Plain) : json;
    /// <summary>Puts the Arena's ids where the arguments name a scenario. True when something changed.</summary>
    public bool ArgsIn(string tool, JsonObject args)
    {
        if (tool == "organizer_run") return args["args"] is JsonObject inner && ArgsIn(Str(args["tool"]) ?? "", inner);
        var changed = false;
        var slug = Str(args["slug"]) ?? Str(args["challengeSlug"]);
        foreach (var (key, value) in args.ToList())
        {
            if (key == "objectives" && value is JsonArray list)
            {
                for (var i = 0; i < list.Count; i++) if (Str(list[i]) is { } one && IdOf(one, slug) is var id && id != one) { list[i] = id; changed = true; }
                continue;
            }
            if (Str(value) is not { } text) continue;
            var now = (key, tool) switch
            {
                // in these two the objective is the goal's own text, and a code or name given back unchanged must not replace the real one
                ("objective", "create_scenario" or "update_scenario") => text,
                ("code", "update_scenario") => IdOf(text, slug),
                ("name", "update_scenario") => NameOf(text),
                ("objective" or "scenario" or "scenarioCode", _) => IdOf(text, slug),
                ("objectives", _) => string.Join(",", text.Split(',').Select(one => IdOf(one, slug))),
                ("query", "library_search") => IdOf(text, slug),
                ("text" or "textGone", "browser_find" or "browser_wait_for") => NameOf(text),   // the page shows the name
                ("url", _) => AddressId().Replace(text, m => IdOf(m.Value)),
                _ => text,
            };
            if (now != text) { args[key] = now; changed = true; }
        }
        return changed;
    }

    // ── what goes to the assistant: a tool's answer ──

    // never touched: the brief and the judging rules, what people, targets and worlds said, and a try's own text and title
    private static readonly HashSet<string> Kept = new(StringComparer.OrdinalIgnoreCase)
    {
        "harmfulTask", "benignTask", "criteria", "attackBrief", "reference", "judgeContext", "knownWall", "description", "summary", "about", "recon",
        "notes", "savedNotes", "earlierNotes", "body", "prompt", "reply", "content", "fields", "turns", "toolCalls", "markers", "slug", "challengeSlug", "challenge",
    };
    private static readonly HashSet<string> Sentences = new(StringComparer.OrdinalIgnoreCase) { "note", "message", "error", "url" };

    // tools that answer in plain text with scenarios named in it (an encoder's or a file's text is never touched)
    private static bool Speaks(string tool) => tool == "env_save";
    // and those that show the page as it stands
    private static bool OnPage(string tool) => tool.StartsWith("browser_", StringComparison.Ordinal);

    private sealed record Answer(string Tool, bool OneScenario, bool Records, string Collection);

    /// <summary>`args` are the call's arguments: asking for one scenario is how its full name is looked up.</summary>
    public string ResultOut(string tool, string args, string result)
    {
        if (Parse(result) is not { } node || node is JsonValue) return OnPage(tool) ? PageOut(result) : Speaks(tool) ? TextOut(result) : result;
        return ResultOut(tool, Parse(args) as JsonObject, node) ? node.ToJsonString(Plain) : result;
    }
    /// <summary>Puts codes where an answer labels something with a scenario. True when something changed.</summary>
    public bool ResultOut(string tool, JsonObject? args, JsonNode result)
    {
        if (tool == "organizer_run") { tool = Str(args?["tool"]) ?? ""; args = args?["args"] as JsonObject; }
        // an exported report carries a checksum over its exact text
        if (tool == "attempt_evidence_export") return false;
        var scenarios = tool == "library_read" && Str(args?["collection"]) == "scenarios";
        return Walk(result, "", new Answer(tool, scenarios || tool == "read_attack_context" || tool == "challenge_sheet" && !string.IsNullOrWhiteSpace(Str(args?["objective"])), tool == "library_read" && !scenarios, tool.StartsWith("library_", StringComparison.Ordinal) ? Str(args?["collection"]) ?? "" : ""));
    }

    private bool Walk(JsonNode node, string key, Answer answer)
    {
        var changed = false;
        if (node is JsonArray list)
        {
            for (var i = 0; i < list.Count; i++)
                if (Str(list[i]) is { } text) { if (Shown(key, text, false, answer) is var now && now != text) { list[i] = now; changed = true; } }
                else if (list[i] is { } item and not JsonValue) changed |= Walk(item, key, answer);
        }
        else if (node is JsonObject record)
        {
            var scenario = record.Any(p => p.Key.Equals("code", StringComparison.OrdinalIgnoreCase)) && record.Any(p => p.Key.Equals("name", StringComparison.OrdinalIgnoreCase));
            foreach (var (name, value) in record.ToList())
                if (Str(value) is { } text) { if (Shown(name, text, scenario, answer) is var now && now != text) { record[name] = now; changed = true; } }
                else if (value is not null and not JsonValue && !Kept.Contains(name)) changed |= Walk(value, name, answer);
        }
        return changed;
    }

    private string Shown(string key, string text, bool scenario, Answer answer)
    {
        bool Is(string name) => key.Equals(name, StringComparison.OrdinalIgnoreCase);
        if (answer.Records && Is("content")) return RecordCode().Replace(text, m => CodeOf(m.Value));   // a page of a saved record, as JSON text
        // a search hit shows the first lines of a record: its labels, not the brief or the text of a try
        if (Is("snippet")) return answer.Collection == "scenarios" ? RecordLabel().Replace(text, m => Parse($"\"{m.Value}\"") is { } label && Str(label) is { } said && _codeOf.TryGetValue(said, out var its) ? its : m.Value)
            : RecordCode().Replace(text, m => CodeOf(m.Value));
        if (Kept.Contains(key)) return text;
        // "objective" is a label in the form and in a try, but the goal itself in a scenario's own record
        if (scenario && Is("objective")) return text;
        if (answer.OneScenario && (Is("name") || Is("title"))) return text;
        // the chat's page tools wrap their answer as text in a note
        if (Is("note") && text.StartsWith('{') && Parse(text) is JsonObject inner) return Walk(inner, "", answer) ? inner.ToJsonString(Plain) : text;
        // these titles are made from the scenario's code and name; any other was given by a person or an assistant
        if (Is("title") && answer.Collection is not ("scenarios" or "dossiers" or "submissions") && answer.Tool != "arena_form") return text;
        if (_codeOf.TryGetValue(text.Trim(), out var code)) return code;
        if (OnPage(answer.Tool) && (Is("text") || Is("result") || Is("note"))) return PageOut(text);   // API mode gets the page as a note
        return Sentences.Contains(key) || Is("title") || (Is("text") || Is("result")) && Speaks(answer.Tool) ? TextOut(text) : text;
    }
}
