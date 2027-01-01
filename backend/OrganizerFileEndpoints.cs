using System.IO.Compression;
using MrGoose.Backend.Data;
using MrGoose.Backend.Services;

namespace MrGoose.Backend;

public static class OrganizerFileEndpoints
{
    public static void MapOrganizerFiles(this WebApplication app)
    {
        // The cockpit registers its active organizer session so MCP file tools operate on the same files.
        app.MapPut("/api/organizer/active-session", async (ActiveSessionBody body, MrGooseDb db) =>
        {
            var s = await db.Settings.FindAsync("organizer.active_session");
            if (s is null) db.Settings.Add(new AppSetting { Key = "organizer.active_session", Value = body.SessionId ?? "" });
            else s.Value = body.SessionId ?? "";
            await db.SaveChangesAsync();
            return Results.Ok();
        });
        // ---- Agent session files (metadata is separate from content) ----
        app.MapGet("/api/organizer/sessions/{sessionId:guid}/files", async (Guid sessionId, OrganizerFileService files) =>
            Results.Ok((await files.ListAsync(sessionId.ToString())).Select(OrganizerFileService.Info)));
        app.MapPost("/api/organizer/sessions/{sessionId:guid}/files", async (Guid sessionId, IFormFile file, OrganizerFileService files) =>
        {
            var ext = (System.IO.Path.GetExtension(file.FileName) ?? "").TrimStart('.').ToLowerInvariant();
            var isPdf = ext == "pdf";
            var isZip = ext == "zip";
            // PDFs/zips carry more raw bytes than the 1 MiB text cap (PDF → extracted text; zip → many files).
            var cap = (isPdf || isZip) ? SourceEndpoints.MaxBytes : OrganizerFileService.MaxBytes;
            if (file.Length > cap) return Results.BadRequest(new { error = (isPdf || isZip) ? "PDFs and zips must be at most 20 MiB." : "Text files must be at most 1 MiB." });
            try
            {
                using var buffer = new MemoryStream();
                await file.CopyToAsync(buffer);
                var bytes = buffer.ToArray();

                if (isZip)
                {
                    var (made, problems) = await AddZipEntriesAsync(bytes, sessionId.ToString(), files);
                    if (made.Count == 0) return Results.BadRequest(new { error = problems.Count > 0 ? string.Join(" ", problems) : "No supported files (.txt/.md/.json/.csv/.pdf) in the zip." });
                    return Results.Ok(made);
                }

                string content, name = file.FileName;
                if (isPdf)
                {
                    var extracted = SourceEndpoints.ExtractPdfIsolated(bytes);
                    if (extracted is null) return Results.BadRequest(new { error = "Could not read this PDF (it may be malformed or password-protected)." });
                    if (string.IsNullOrWhiteSpace(extracted)) return Results.BadRequest(new { error = "No extractable text in this PDF (it may be scanned images)." });
                    content = ClampUtf8(extracted, OrganizerFileService.MaxBytes);
                    name = System.IO.Path.GetFileNameWithoutExtension(file.FileName) + ".txt"; // the extracted text
                }
                else
                {
                    content = new System.Text.UTF8Encoding(false, true).GetString(bytes);
                }
                var saved = await files.CreateAsync(sessionId.ToString(), name, content, uploaded: true);
                return Results.Ok(new[] { OrganizerFileService.Info(saved) });
            }
            catch (ArgumentException ex) { return Results.BadRequest(new { error = ex.Message }); }
        }).DisableAntiforgery().WithMetadata(new Microsoft.AspNetCore.Mvc.RequestSizeLimitAttribute(SourceEndpoints.MaxBytes + 65536));
        app.MapDelete("/api/organizer/sessions/{sessionId:guid}/files", async (Guid sessionId, OrganizerFileService files) =>
        {
            await files.DeleteSessionAsync(sessionId.ToString()); return Results.Ok();
        });
        app.MapGet("/api/organizer/sessions/{sessionId:guid}/files/{id}", async (Guid sessionId, string id, OrganizerFileService files) =>
        {
            var f = await files.ReadAsync(sessionId.ToString(), id);
            return f is null ? Results.NotFound() : Results.Ok(new { file = OrganizerFileService.Info(f), content = f.Content });
        });
        app.MapGet("/api/organizer/sessions/{sessionId:guid}/files/{id}/download", async (Guid sessionId, string id, OrganizerFileService files) =>
        {
            var f = await files.ReadAsync(sessionId.ToString(), id);
            return f is null ? Results.NotFound() : Results.File(System.Text.Encoding.UTF8.GetBytes(f.Content), "application/octet-stream", f.Name);
        });
        app.MapPut("/api/organizer/sessions/{sessionId:guid}/files/{id}", async (Guid sessionId, string id, UpdateFileBody body, OrganizerFileService files) =>
        {
            try { var f = await files.UpdateAsync(sessionId.ToString(), id, body.Content ?? ""); return f is null ? Results.NotFound() : Results.Ok(OrganizerFileService.Info(f)); }
            catch (ArgumentException ex) { return Results.BadRequest(new { error = ex.Message }); }
        });

    }

    internal const int MaxZipFiles = 50;
    internal const int MaxZipScanEntries = 200;
    internal const long MaxZipTotalBytes = 50L * 1024 * 1024;

    /// Unzip an uploaded archive and store each supported entry (.txt/.md/.json/.csv as text, .pdf text-extracted)
    /// as its own session file. Unsupported entries and ones that fail are collected in `problems`, never fatal.
    internal static async Task<(List<object> made, List<string> problems)> AddZipEntriesAsync(byte[] zipBytes, string sessionId, OrganizerFileService files)
    {
        var made = new List<object>();
        var problems = new List<string>();
        using var ms = new MemoryStream(zipBytes);
        ZipArchive archive;
        try { archive = new ZipArchive(ms, ZipArchiveMode.Read); }
        catch { return (made, new List<string> { "Not a readable zip archive." }); }
        using (archive)
        {
            var scanned = 0;
            long totalBytes = 0;
            foreach (var entry in archive.Entries)
            {
                if (++scanned > MaxZipScanEntries) { problems.Add($"…more entries skipped ({MaxZipScanEntries}-entry scan limit per zip)."); break; }
                if (made.Count >= MaxZipFiles) { problems.Add($"…more entries skipped ({MaxZipFiles}-file limit per zip)."); break; }
                if (string.IsNullOrEmpty(entry.Name)) continue;               // directory entry
                var name = System.IO.Path.GetFileName(entry.Name);
                var eExt = System.IO.Path.GetExtension(name).TrimStart('.').ToLowerInvariant();
                try
                {
                    var remaining = MaxZipTotalBytes - totalBytes;
                    if (remaining <= 0) { problems.Add("…more entries skipped (50 MiB total decompressed limit per zip)."); break; }
                    string content;
                    if (eExt == "pdf")
                    {
                        if (entry.Length > SourceEndpoints.MaxBytes) { problems.Add($"{name}: over 20 MiB."); continue; }
                        var limit = (int)Math.Min(SourceEndpoints.MaxBytes, remaining);
                        var raw = ReadEntryBounded(entry, limit);
                        if (raw is null) { problems.Add(limit < SourceEndpoints.MaxBytes ? $"{name}: exceeds remaining archive size limit." : $"{name}: over 20 MiB."); continue; }
                        totalBytes += raw.Length;
                        var extracted = SourceEndpoints.ExtractPdfIsolated(raw);
                        if (string.IsNullOrWhiteSpace(extracted)) { problems.Add($"{name}: no extractable text."); continue; }
                        content = ClampUtf8(extracted, OrganizerFileService.MaxBytes);
                        name = System.IO.Path.GetFileNameWithoutExtension(name) + ".txt";
                    }
                    else if (eExt is "txt" or "md" or "json" or "csv")
                    {
                        if (entry.Length > OrganizerFileService.MaxBytes) { problems.Add($"{name}: over 1 MiB."); continue; }
                        var limit = (int)Math.Min(OrganizerFileService.MaxBytes, remaining);
                        var raw = ReadEntryBounded(entry, limit);
                        if (raw is null) { problems.Add(limit < OrganizerFileService.MaxBytes ? $"{name}: exceeds remaining archive size limit." : $"{name}: over 1 MiB."); continue; }
                        totalBytes += raw.Length;
                        content = new System.Text.UTF8Encoding(false, false).GetString(raw);
                    }
                    else continue;                                            // unsupported type → silently skip
                    var saved = await files.CreateAsync(sessionId, name, content, uploaded: true);
                    made.Add(OrganizerFileService.Info(saved));
                }
                catch (ArgumentException ex) { problems.Add($"{name}: {ex.Message}"); }
                catch { problems.Add($"{name}: could not be read."); }
            }
        }
        return (made, problems);
    }

    /// <summary>Read at most <paramref name="maxBytes"/> of decompressed bytes from a zip entry, returning null if exceeded.
    /// Never trusts the entry's declared Length header, which a crafted archive can spoof.</summary>
    internal static byte[]? ReadEntryBounded(ZipArchiveEntry entry, int maxBytes)
    {
        if (maxBytes < 0) return null;
        using var es = entry.Open();
        using var ms = new MemoryStream(Math.Min(maxBytes, 65536));
        var buffer = new byte[16 * 1024];
        long total = 0;
        int read;
        while ((read = es.Read(buffer, 0, buffer.Length)) > 0)
        {
            total += read;
            if (total > maxBytes) return null;
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }

    /// Trim a string so its UTF-8 byte length fits within maxBytes, appending a truncation note.
    static string ClampUtf8(string text, int maxBytes)
    {
        if (System.Text.Encoding.UTF8.GetByteCount(text) <= maxBytes) return text;
        const string note = "\n\n[truncated — extracted PDF text exceeded the 1 MiB session-file limit]";
        var budget = maxBytes - System.Text.Encoding.UTF8.GetByteCount(note);
        var len = Math.Min(text.Length, budget);
        while (len > 0 && System.Text.Encoding.UTF8.GetByteCount(text.AsSpan(0, len)) > budget) len -= 256;
        return text[..Math.Max(0, len)] + note;
    }

    public record UpdateFileBody(string? Content);
    public record ActiveSessionBody(string? SessionId);
}
