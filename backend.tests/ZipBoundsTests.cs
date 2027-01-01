using System.IO.Compression;
using System.Text;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend;
using MrGoose.Backend.Data;
using MrGoose.Backend.Services;
using Xunit;

namespace MrGoose.Backend.Tests;

public class ZipBoundsTests
{
    private static byte[] MakeZip(params (string Name, byte[] Data)[] entries)
    {
        using var ms = new MemoryStream();
        using (var archive = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (name, data) in entries)
            {
                var entry = archive.CreateEntry(name, CompressionLevel.Optimal);
                using var es = entry.Open();
                es.Write(data, 0, data.Length);
            }
        }
        return ms.ToArray();
    }

    private static (SqliteConnection Conn, MrGooseDb Db) CreateDb()
    {
        var conn = new SqliteConnection("Data Source=:memory:");
        conn.Open();
        var options = new DbContextOptionsBuilder<MrGooseDb>().UseSqlite(conn).Options;
        var db = new MrGooseDb(options);
        db.Database.EnsureCreated();
        db.Database.ExecuteSqlRaw(OrganizerFileService.SchemaSql);
        return (conn, db);
    }

    [Fact]
    public void ReadEntryBounded_ReturnsBytes_UpToExactLimit()
    {
        var payload = Encoding.UTF8.GetBytes(new string('a', 1024));
        using var ms = new MemoryStream(MakeZip(("ok.txt", payload)));
        using var archive = new ZipArchive(ms, ZipArchiveMode.Read);

        var read = OrganizerFileEndpoints.ReadEntryBounded(archive.Entries[0], 1024);

        Assert.Equal(payload, read);
    }

    [Fact]
    public void ReadEntryBounded_ReturnsNull_WhenEntryExceedsLimit()
    {
        // High-ratio entry: ~2 KiB compressed, 2 MiB decompressed.
        var bomb = new byte[2 * 1024 * 1024];
        using var ms = new MemoryStream(MakeZip(("bomb.txt", bomb)));
        using var archive = new ZipArchive(ms, ZipArchiveMode.Read);

        var read = OrganizerFileEndpoints.ReadEntryBounded(archive.Entries[0], OrganizerFileService.MaxBytes);

        Assert.Null(read);
    }

    [Fact]
    public async Task AddZipEntriesAsync_RejectsEntriesPastCumulativeByteLimit()
    {
        var (conn, db) = CreateDb();
        await using var _ = conn;
        await using var __ = db;
        var files = new OrganizerFileService(db);

        // Each PDF is under the 20 MiB per-file limit, but together they total 57 MiB (> 50 MiB archive cap).
        var part = new byte[19 * 1024 * 1024];
        var zip = MakeZip(("a.pdf", part), ("b.pdf", part), ("c.pdf", part));

        var (_, problems) = await OrganizerFileEndpoints.AddZipEntriesAsync(zip, Guid.NewGuid().ToString(), files);

        Assert.Contains(problems, p => p.Contains("c.pdf") && p.Contains("archive size limit", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task AddZipEntriesAsync_StopsAfterEntryScanLimit()
    {
        var (conn, db) = CreateDb();
        await using var _ = conn;
        await using var __ = db;
        var files = new OrganizerFileService(db);

        var entries = Enumerable.Range(0, 250).Select(i => ($"skip-{i}.bin", new byte[] { 1 })).ToArray();
        var (made, problems) = await OrganizerFileEndpoints.AddZipEntriesAsync(MakeZip(entries), Guid.NewGuid().ToString(), files);

        Assert.Empty(made);
        Assert.Contains(problems, p => p.Contains("scan limit", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ImportExportZipAsync_SkipsOversizedSubmissionWithoutCrashing()
    {
        var (conn, db) = CreateDb();
        await using var _ = conn;
        await using var __ = db;
        var imp = new ImportService(db);

        var hugeJson = Encoding.UTF8.GetBytes("{\"submissionId\":\"x\",\"title\":\"" + new string('z', 6 * 1024 * 1024) + "\"}");
        var goodJson = Encoding.UTF8.GetBytes("{\"submissionId\":\"sub-1\",\"scenario\":\"WB1S1 - Test\",\"title\":\"hello\",\"model\":\"Model A\",\"status\":\"done\"}");
        var zip = MakeZip(("submission-big.json", hugeJson), ("submission-ok.json", goodJson));

        using var ms = new MemoryStream(zip);
        var result = await imp.ImportExportZipAsync(ms);

        Assert.Equal(1, result.Submissions);
        Assert.Contains(result.Notes, n => n.Contains("submission-big.json") && n.Contains("size limit", StringComparison.OrdinalIgnoreCase));
    }
}
