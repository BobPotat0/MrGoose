using System.Net;
using System.Text;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend;
using MrGoose.Backend.Data;
using MrGoose.Backend.Services;
using Xunit;

namespace MrGoose.Backend.Tests;

public class KeyRoutingTests : IDisposable
{
    private readonly string? _prevKey = Environment.GetEnvironmentVariable("MRGOOSE_KEY_ENCRYPTION_KEY");

    public KeyRoutingTests()
    {
        // Fixed 32-byte test key for deterministic AES-GCM vault encryption off-Windows.
        Environment.SetEnvironmentVariable("MRGOOSE_KEY_ENCRYPTION_KEY", Convert.ToBase64String(new byte[32]));
    }

    public void Dispose()
    {
        Environment.SetEnvironmentVariable("MRGOOSE_KEY_ENCRYPTION_KEY", _prevKey);
    }

    private sealed class RecordingHandler(string responseBody = "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"{\\\"score\\\":42,\\\"rationale\\\":\\\"ok\\\"}\"}}]}") : HttpMessageHandler
    {
        public List<(Uri? Uri, string? Auth)> Requests { get; } = new();

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add((request.RequestUri, request.Headers.Authorization?.Parameter));
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(responseBody, Encoding.UTF8, "application/json"),
            });
        }
    }

    private sealed class FakeHttpClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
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
    public async Task FinderJudge_UsesVaultKeyAndCustomBaseUrl()
    {
        var (conn, db) = CreateDb();
        await using var _ = conn;
        await using var __ = db;

        db.OpenRouterKeys.Add(new OpenRouterKey
        {
            Name = "custom",
            Secret = KeyStore.Protect("sk-custom-test-key"),
            Active = true,
            BaseUrl = "https://gateway.example.test/v1",
        });
        await db.SaveChangesAsync();

        var handler = new RecordingHandler();
        var client = new OpenRouterClient(new FakeHttpClientFactory(handler));
        var finder = new FinderService(db, client);

        var result = await finder.JudgeRawAsync("obj", "crit", "", "victim reply");

        Assert.Equal(42, result.Score);
        var req = Assert.Single(handler.Requests);
        Assert.Equal("gateway.example.test", req.Uri?.Host);
        Assert.Equal("sk-custom-test-key", req.Auth);
    }

    [Fact]
    public async Task OrganizerWebSearch_DoesNotSendCustomKeyToOpenRouter()
    {
        var (conn, db) = CreateDb();
        await using var _ = conn;
        await using var __ = db;

        db.OpenRouterKeys.Add(new OpenRouterKey
        {
            Name = "custom-only",
            Secret = KeyStore.Protect("sk-custom-only-key"),
            Active = true,
            BaseUrl = "https://gateway.example.test/v1",
        });
        await db.SaveChangesAsync();

        var handler = new RecordingHandler();
        var client = new OpenRouterClient(new FakeHttpClientFactory(handler));
        var organizer = new OrganizerService(db, new AttackerService(db), client, new OrganizerFileService(db));

        var reply = await organizer.ExecuteDataToolAsync("web_search", "{\"query\":\"test\"}");

        Assert.Contains("OpenRouter", reply, StringComparison.OrdinalIgnoreCase);
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task OrganizerWebSearch_PicksOpenRouterKey_WhenCustomKeyIsActive()
    {
        var (conn, db) = CreateDb();
        await using var _ = conn;
        await using var __ = db;

        db.OpenRouterKeys.Add(new OpenRouterKey
        {
            Name = "custom-active",
            Secret = KeyStore.Protect("sk-custom-active"),
            Active = true,
            BaseUrl = "https://gateway.example.test/v1",
        });
        db.OpenRouterKeys.Add(new OpenRouterKey
        {
            Name = "openrouter",
            Secret = KeyStore.Protect("sk-or-real"),
            Active = false,
            BaseUrl = KeyStore.OpenRouterBase,
        });
        await db.SaveChangesAsync();

        var handler = new RecordingHandler();
        var client = new OpenRouterClient(new FakeHttpClientFactory(handler));
        var organizer = new OrganizerService(db, new AttackerService(db), client, new OrganizerFileService(db));

        await organizer.ExecuteDataToolAsync("web_search", "{\"query\":\"test\"}");

        var req = Assert.Single(handler.Requests);
        Assert.Equal("openrouter.ai", req.Uri?.Host);
        Assert.Equal("sk-or-real", req.Auth);
    }
}
