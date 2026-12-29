using System.Security.Cryptography;
using System.Text;
using Microsoft.EntityFrameworkCore;
using MrGoose.Backend.Data;

namespace MrGoose.Backend.Services;

/// <summary>Stores OpenRouter API keys encrypted at rest with Windows DPAPI (CurrentUser scope), with a
/// AES-GCM with an OS-wrapped desktop key off-Windows. Resolves the active key; reads legacy
/// Settings["openrouter.key"] so older stores keep working.</summary>
public static class KeyStore
{
    private const string Dpapi = "dpapi:";
    private const string Plain = "plain:";
    private const string Vault = "vault:";

    private static byte[] DesktopKey()
    {
        var value = Environment.GetEnvironmentVariable("MRGOOSE_KEY_ENCRYPTION_KEY");
        var key = string.IsNullOrEmpty(value) ? [] : Convert.FromBase64String(value);
        return key.Length == 32 ? key : throw new InvalidOperationException("Secure desktop key storage is unavailable.");
    }

    /// <summary>Keep only printable ASCII — a key pasted from a web page can carry invisible/non-ASCII chars
    /// that break the HTTP Authorization header.</summary>
    public static string Clean(string s) => new((s ?? "").Where(c => c > 32 && c < 127).ToArray());

    public static string Protect(string plain)
    {
        plain = Clean(plain);
        if (string.IsNullOrEmpty(plain)) return "";
        if (OperatingSystem.IsWindows() && string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("MRGOOSE_KEY_ENCRYPTION_KEY")))
        {
            try
            {
                var enc = ProtectedData.Protect(Encoding.UTF8.GetBytes(plain), null, DataProtectionScope.CurrentUser);
                return Dpapi + Convert.ToBase64String(enc);
            }
            catch (CryptographicException ex) { throw new InvalidOperationException("Windows key encryption failed.", ex); }
        }
        var nonce = RandomNumberGenerator.GetBytes(12);
        var bytes = Encoding.UTF8.GetBytes(plain);
        var ciphertext = new byte[bytes.Length]; var tag = new byte[16];
        using var aes = new AesGcm(DesktopKey(), 16);
        aes.Encrypt(nonce, bytes, ciphertext, tag);
        return Vault + Convert.ToBase64String([.. nonce, .. tag, .. ciphertext]);
    }

    public static string Unprotect(string stored)
    {
        if (string.IsNullOrEmpty(stored)) return "";
        try
        {
            if (stored.StartsWith(Vault, StringComparison.Ordinal))
            {
                var bytes = Convert.FromBase64String(stored[Vault.Length..]);
                if (bytes.Length < 28) return "";
                var plaintext = new byte[bytes.Length - 28];
                using var aes = new AesGcm(DesktopKey(), 16);
                aes.Decrypt(bytes.AsSpan(0, 12), bytes.AsSpan(28), bytes.AsSpan(12, 16), plaintext);
                return Encoding.UTF8.GetString(plaintext);
            }
            if (stored.StartsWith(Dpapi, StringComparison.Ordinal) && OperatingSystem.IsWindows())
                return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(stored[Dpapi.Length..]), null, DataProtectionScope.CurrentUser));
            if (stored.StartsWith(Plain, StringComparison.Ordinal))
                return Encoding.UTF8.GetString(Convert.FromBase64String(stored[Plain.Length..]));
        }
        catch { return ""; }
        if (stored.StartsWith(Dpapi, StringComparison.Ordinal)) return ""; // Windows keys cannot be moved to another OS.
        return stored;   // legacy plaintext
    }

    /// <summary>The active key's plaintext (or any stored key, or the legacy Settings key). "" if none.</summary>
    public static async Task<string> GetActiveKeyAsync(MrGooseDb db)
    {
        var k = await db.OpenRouterKeys.FirstOrDefaultAsync(x => x.Active) ?? await db.OpenRouterKeys.OrderBy(x => x.Id).FirstOrDefaultAsync();
        if (k is not null) { var v = Unprotect(k.Secret); if (!string.IsNullOrWhiteSpace(v)) return v; }
        return (await db.Settings.FindAsync("openrouter.key"))?.Value ?? "";
    }

    public const string OpenRouterBase = "https://openrouter.ai/api/v1";
    public const string AbliteratorBase = "https://abliterator.ai/v1";

    /// <summary>Infer a key's provider gateway from its prefix (sk-abl- → abliterator), else OpenRouter.</summary>
    public static string InferBaseUrl(string plainSecret) =>
        Clean(plainSecret).StartsWith("sk-abl-", StringComparison.Ordinal) ? AbliteratorBase : OpenRouterBase;

    /// <summary>A stored key's effective gateway ("" → OpenRouter default).</summary>
    public static string EffectiveBase(OpenRouterKey k) => string.IsNullOrWhiteSpace(k.BaseUrl) ? OpenRouterBase : k.BaseUrl.Trim().TrimEnd('/');

    /// <summary>True when a base URL is a CUSTOM (non-OpenRouter) OpenAI-compatible gateway — any API the operator entered.</summary>
    public static bool IsCustomBase(string? baseUrl) => !string.IsNullOrWhiteSpace(baseUrl)
        && !baseUrl.Trim().TrimEnd('/').Equals(OpenRouterBase, StringComparison.OrdinalIgnoreCase);

    /// <summary>Validate an operator-entered gateway base URL before the API key is ever sent to it. Requires an absolute
    /// https URL (plain http only for a loopback gateway), no embedded credentials, query or fragment, and refuses
    /// link-local / cloud-metadata addresses. Returns the normalized URL (no trailing slash).</summary>
    public static bool TryNormalizeBaseUrl(string entered, out string normalized, out string error)
    {
        normalized = ""; error = "";
        if (!Uri.TryCreate(entered.Trim(), UriKind.Absolute, out var uri)) { error = "base URL must be an absolute URL"; return false; }
        if (!string.IsNullOrEmpty(uri.UserInfo)) { error = "base URL must not contain credentials"; return false; }
        if (!string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)) { error = "base URL must not contain a query or fragment"; return false; }
        var loopback = uri.IsLoopback;
        if (uri.Scheme != Uri.UriSchemeHttps && !(uri.Scheme == Uri.UriSchemeHttp && loopback)) { error = "base URL must use https (http is allowed only for localhost)"; return false; }
        if (System.Net.IPAddress.TryParse(uri.IdnHost, out var ip))
        {
            var b = ip.GetAddressBytes();
            var linkLocal = ip.IsIPv6LinkLocal || (b.Length == 4 && b[0] == 169 && b[1] == 254);   // includes 169.254.169.254 metadata
            if (linkLocal || ip.Equals(System.Net.IPAddress.Any) || ip.Equals(System.Net.IPAddress.IPv6Any)) { error = "base URL host is not allowed"; return false; }
        }
        normalized = uri.GetLeftPart(UriPartial.Path).TrimEnd('/');
        return true;
    }

    public record ResolvedKey(string Key, string BaseUrl);

    /// <summary>Resolve the API key + gateway a role should use. provider: "" → the active key as-is;
    /// "openrouter" → a key on the OpenRouter gateway; "custom" → a key on a custom gateway; a URL → a key on that URL.
    /// Falls back to the active key, then the legacy Settings key.</summary>
    public static async Task<ResolvedKey> ResolveAsync(MrGooseDb db, string? provider = null)
    {
        var p = (provider ?? "").Trim();
        var keys = await db.OpenRouterKeys.OrderByDescending(x => x.Active).ThenBy(x => x.Id).ToListAsync();
        OpenRouterKey? pick = null;
        if (p.StartsWith("http", StringComparison.OrdinalIgnoreCase))
        { var want = p.TrimEnd('/'); pick = keys.FirstOrDefault(k => EffectiveBase(k).Equals(want, StringComparison.OrdinalIgnoreCase)); }
        else if (p.Equals("custom", StringComparison.OrdinalIgnoreCase) || p.Equals("abliterator", StringComparison.OrdinalIgnoreCase)) pick = keys.FirstOrDefault(k => IsCustomBase(k.BaseUrl));
        else if (p.Equals("openrouter", StringComparison.OrdinalIgnoreCase)) pick = keys.FirstOrDefault(k => !IsCustomBase(k.BaseUrl));
        pick ??= keys.FirstOrDefault(x => x.Active) ?? keys.FirstOrDefault();
        if (pick is not null) { var v = Unprotect(pick.Secret); if (!string.IsNullOrWhiteSpace(v)) return new ResolvedKey(v, EffectiveBase(pick)); }
        var legacy = (await db.Settings.FindAsync("openrouter.key"))?.Value ?? "";
        return new ResolvedKey(legacy, OpenRouterBase);
    }

    public static string Last4(string stored)
    {
        var v = Unprotect(stored);
        return v.Length <= 4 ? "••••" : "…" + v[^4..];
    }
}
