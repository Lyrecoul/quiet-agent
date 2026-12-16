/*
 * quiet-sandbox-win.c
 *
 * Native Windows AppContainer + Job Object command sandbox helper for Quiet Agent.
 * Zero external dependencies; compiles cleanly under MinGW/Zig (x64 & arm64) and MSVC.
 *
 * Usage:
 *   quiet-sandbox-win.exe --version
 *   quiet-sandbox-win.exe --probe
 *   quiet-sandbox-win.exe --workspace <absPath> [--allow-network] [--preserve-home]
 *       [--ro-dir <absPath>]... [--deny-path <absPath>]... -- <rawCommand>
 */

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif

#include <windows.h>
#include <userenv.h>
#include <aclapi.h>
#include <sddl.h>
#include <shellapi.h>
#include <objbase.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>

#define SANDBOX_HELPER_VERSION "0.1.0"
#define TOOLCHAIN_CAPABILITY_NAME L"QuietAgent.Toolchain.RO"
#define PROBE_PROFILE_NAME L"QuietAgent.Sandbox.Probe"

#ifndef FILE_DELETE_CHILD
#define FILE_DELETE_CHILD 0x0040
#endif

typedef BOOL (WINAPI *PFN_DeriveCapabilitySidsFromName)(
    LPCWSTR CapName,
    PSID **CapabilityGroupSids,
    DWORD *CapabilityGroupSidCount,
    PSID **CapabilitySids,
    DWORD *CapabilitySidCount
);

/* -------------------------------------------------------------------------- */
/* Utility & Error Reporting                                                  */
/* -------------------------------------------------------------------------- */

static void print_win32_error(const wchar_t *context, DWORD err) {
    wchar_t *msg = NULL;
    DWORD len = FormatMessageW(
        FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        NULL,
        err,
        MAKELANGID(LANG_ENGLISH, SUBLANG_ENGLISH_US),
        (LPWSTR)&msg,
        0,
        NULL
    );
    if (len == 0 || !msg) {
        len = FormatMessageW(
            FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
            NULL,
            err,
            0,
            (LPWSTR)&msg,
            0,
            NULL
        );
    }
    if (msg && len > 0) {
        while (len > 0 && (msg[len - 1] == L'\r' || msg[len - 1] == L'\n' || msg[len - 1] == L' ')) {
            msg[--len] = L'\0';
        }
        fwprintf(stderr, L"[win-sandbox] %ls (error %lu: %ls)\n", context, (unsigned long)err, msg);
        LocalFree(msg);
    } else {
        fwprintf(stderr, L"[win-sandbox] %ls (error %lu)\n", context, (unsigned long)err);
    }
}

static wchar_t *dup_wstr(const wchar_t *s) {
    if (!s) return NULL;
    size_t len = wcslen(s);
    wchar_t *out = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
    if (!out) return NULL;
    memcpy(out, s, (len + 1) * sizeof(wchar_t));
    return out;
}

static int ensure_dir_single(const wchar_t *path) {
    if (CreateDirectoryW(path, NULL)) return 1;
    return GetLastError() == ERROR_ALREADY_EXISTS ? 1 : 0;
}

static int ensure_dir_recursive(const wchar_t *path) {
    wchar_t *copy = dup_wstr(path);
    if (!copy) return 0;
    size_t len = wcslen(copy);
    if (len == 0) {
        free(copy);
        return 0;
    }

    size_t start = 0;
    if (len >= 3 && copy[1] == L':' && (copy[2] == L'\\' || copy[2] == L'/')) {
        start = 3;
    } else if (len >= 2 && copy[0] == L'\\' && copy[1] == L'\\') {
        start = 2;
    }

    for (size_t i = start; i < len; i++) {
        if (copy[i] == L'\\' || copy[i] == L'/') {
            wchar_t saved = copy[i];
            copy[i] = L'\0';
            if (wcslen(copy) > 0 && !ensure_dir_single(copy)) {
                free(copy);
                return 0;
            }
            copy[i] = saved;
        }
    }
    int ok = ensure_dir_single(copy);
    free(copy);
    return ok;
}

static void remove_dir_recursive_best_effort(const wchar_t *dirPath) {
    size_t baseLen = wcslen(dirPath);
    wchar_t *pattern = (wchar_t *)malloc((baseLen + 8) * sizeof(wchar_t));
    if (!pattern) return;
    swprintf(pattern, baseLen + 8, L"%ls\\*", dirPath);

    WIN32_FIND_DATAW ffd;
    HANDLE hFind = FindFirstFileW(pattern, &ffd);
    free(pattern);
    if (hFind != INVALID_HANDLE_VALUE) {
        do {
            if (wcscmp(ffd.cFileName, L".") == 0 || wcscmp(ffd.cFileName, L"..") == 0) {
                continue;
            }
            size_t childCap = baseLen + wcslen(ffd.cFileName) + 4;
            wchar_t *child = (wchar_t *)malloc(childCap * sizeof(wchar_t));
            if (!child) continue;
            swprintf(child, childCap, L"%ls\\%ls", dirPath, ffd.cFileName);

            if (ffd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
                if (ffd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                    RemoveDirectoryW(child);
                } else {
                    SetFileAttributesW(child, FILE_ATTRIBUTE_NORMAL);
                    DeleteFileW(child);
                }
            } else if (ffd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                remove_dir_recursive_best_effort(child);
            } else {
                SetFileAttributesW(child, FILE_ATTRIBUTE_NORMAL);
                DeleteFileW(child);
            }
            free(child);
        } while (FindNextFileW(hFind, &ffd));
        FindClose(hFind);
    }

    SetFileAttributesW(dirPath, FILE_ATTRIBUTE_NORMAL);
    RemoveDirectoryW(dirPath);
}

/* -------------------------------------------------------------------------- */
/* Minimal Self-Contained SHA-256                                             */
/* -------------------------------------------------------------------------- */

static uint32_t rotr32(uint32_t x, uint32_t n) {
    return (x >> n) | (x << (32U - n));
}

static void sha256_bytes(const uint8_t *data, size_t len, uint8_t out[32]) {
    static const uint32_t K[64] = {
        0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U, 0x3956c25bU, 0x59f111f1U, 0x923f82a4U, 0xab1c5ed5U,
        0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U, 0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U,
        0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU, 0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
        0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U, 0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U,
        0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U, 0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U,
        0xa2bfe8a1U, 0xa81a664bU, 0xc24b8b70U, 0xc76c51a3U, 0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
        0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U, 0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
        0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U, 0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U
    };
    uint32_t H[8] = {
        0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U, 0xa54ff53aU,
        0x510e527fU, 0x9b05688cU, 0x1f83d9abU, 0x5be0cd19U
    };

    size_t totalPadded = ((len + 9U + 63U) / 64U) * 64U;
    uint8_t *buf = (uint8_t *)calloc(totalPadded, 1);
    if (!buf) {
        memset(out, 0, 32);
        return;
    }
    if (len > 0) memcpy(buf, data, len);
    buf[len] = 0x80;
    uint64_t bitLen = (uint64_t)len * 8ULL;
    for (int i = 0; i < 8; i++) {
        buf[totalPadded - 1 - i] = (uint8_t)((bitLen >> (i * 8)) & 0xffU);
    }

    for (size_t offset = 0; offset < totalPadded; offset += 64) {
        uint32_t W[64];
        for (int t = 0; t < 16; t++) {
            const uint8_t *p = buf + offset + (t * 4);
            W[t] = ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
        }
        for (int t = 16; t < 64; t++) {
            uint32_t s0 = rotr32(W[t - 15], 7) ^ rotr32(W[t - 15], 18) ^ (W[t - 15] >> 3);
            uint32_t s1 = rotr32(W[t - 2], 17) ^ rotr32(W[t - 2], 19) ^ (W[t - 2] >> 10);
            W[t] = W[t - 16] + s0 + W[t - 7] + s1;
        }
        uint32_t a = H[0], b = H[1], c = H[2], d = H[3];
        uint32_t e = H[4], f = H[5], g = H[6], h = H[7];
        for (int t = 0; t < 64; t++) {
            uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
            uint32_t ch = (e & f) ^ ((~e) & g);
            uint32_t temp1 = h + S1 + ch + K[t] + W[t];
            uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
            uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            uint32_t temp2 = S0 + maj;
            h = g; g = f; f = e; e = d + temp1;
            d = c; c = b; b = a; a = temp1 + temp2;
        }
        H[0] += a; H[1] += b; H[2] += c; H[3] += d;
        H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    }
    free(buf);

    for (int i = 0; i < 8; i++) {
        out[i * 4 + 0] = (uint8_t)((H[i] >> 24) & 0xffU);
        out[i * 4 + 1] = (uint8_t)((H[i] >> 16) & 0xffU);
        out[i * 4 + 2] = (uint8_t)((H[i] >> 8) & 0xffU);
        out[i * 4 + 3] = (uint8_t)(H[i] & 0xffU);
    }
}

/* -------------------------------------------------------------------------- */
/* Path Canonicalization & NTFS ACL Helpers                                   */
/* -------------------------------------------------------------------------- */

static wchar_t *canonicalize_existing_path(const wchar_t *inputPath) {
    DWORD fullLen = GetFullPathNameW(inputPath, 0, NULL, NULL);
    if (fullLen == 0) return NULL;
    wchar_t *fullPath = (wchar_t *)malloc((fullLen + 1) * sizeof(wchar_t));
    if (!fullPath) return NULL;
    if (GetFullPathNameW(inputPath, fullLen + 1, fullPath, NULL) == 0) {
        free(fullPath);
        return NULL;
    }

    HANDLE hFile = CreateFileW(
        fullPath,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL
    );
    if (hFile == INVALID_HANDLE_VALUE) {
        free(fullPath);
        return NULL;
    }

    DWORD finalLen = GetFinalPathNameByHandleW(hFile, NULL, 0, VOLUME_NAME_DOS);
    if (finalLen == 0) {
        CloseHandle(hFile);
        return fullPath;
    }

    wchar_t *finalPath = (wchar_t *)malloc((finalLen + 1) * sizeof(wchar_t));
    if (!finalPath) {
        CloseHandle(hFile);
        return fullPath;
    }
    DWORD got = GetFinalPathNameByHandleW(hFile, finalPath, finalLen + 1, VOLUME_NAME_DOS);
    CloseHandle(hFile);
    if (got == 0 || got >= finalLen + 1) {
        free(finalPath);
        return fullPath;
    }
    free(fullPath);

    /* Strip \\?\ prefix when safely under MAX_PATH */
    if (wcsncmp(finalPath, L"\\\\?\\UNC\\", 8) == 0) {
        size_t restLen = wcslen(finalPath + 8);
        if (restLen + 3 < MAX_PATH) {
            wchar_t *unc = (wchar_t *)malloc((restLen + 3) * sizeof(wchar_t));
            if (unc) {
                unc[0] = L'\\';
                unc[1] = L'\\';
                memcpy(unc + 2, finalPath + 8, (restLen + 1) * sizeof(wchar_t));
                free(finalPath);
                return unc;
            }
        }
    } else if (wcsncmp(finalPath, L"\\\\?\\", 4) == 0) {
        size_t restLen = wcslen(finalPath + 4);
        if (restLen + 1 < MAX_PATH) {
            wchar_t *clean = dup_wstr(finalPath + 4);
            if (clean) {
                free(finalPath);
                return clean;
            }
        }
    }
    return finalPath;
}

static int check_volume_supports_acls(const wchar_t *path) {
    wchar_t volRoot[MAX_PATH + 1];
    if (!GetVolumePathNameW(path, volRoot, MAX_PATH)) {
        return 0;
    }
    DWORD fsFlags = 0;
    if (!GetVolumeInformationW(volRoot, NULL, 0, NULL, NULL, &fsFlags, NULL, 0)) {
        return 0;
    }
    return (fsFlags & FILE_PERSISTENT_ACLS) != 0;
}

static int dacl_has_matching_ace(
    PACL dacl,
    PSID sid,
    ACCESS_MASK requiredMask,
    int isDeny,
    int isDir
) {
    if (!dacl) return 0;
    ACL_SIZE_INFORMATION info;
    if (!GetAclInformation(dacl, &info, sizeof(info), AclSizeInformation)) {
        return 0;
    }

    BYTE expectedType = isDeny ? ACCESS_DENIED_ACE_TYPE : ACCESS_ALLOWED_ACE_TYPE;
    BYTE requiredInherit = isDir ? (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) : 0;

    for (DWORD i = 0; i < info.AceCount; i++) {
        LPVOID rawAce = NULL;
        if (!GetAce(dacl, i, &rawAce) || !rawAce) continue;
        PACE_HEADER hdr = (PACE_HEADER)rawAce;
        if (hdr->AceType != expectedType) continue;
        if (hdr->AceFlags & INHERIT_ONLY_ACE) continue;
        if (isDir && (hdr->AceFlags & requiredInherit) != requiredInherit) continue;

        PSID aceSid = NULL;
        ACCESS_MASK aceMask = 0;
        if (isDeny) {
            PACCESS_DENIED_ACE denied = (PACCESS_DENIED_ACE)rawAce;
            aceMask = denied->Mask;
            aceSid = (PSID)&denied->SidStart;
        } else {
            PACCESS_ALLOWED_ACE allowed = (PACCESS_ALLOWED_ACE)rawAce;
            aceMask = allowed->Mask;
            aceSid = (PSID)&allowed->SidStart;
        }

        if (IsValidSid(aceSid) && EqualSid(aceSid, sid) && (aceMask & requiredMask) == requiredMask) {
            return 1;
        }
    }
    return 0;
}

static DWORD ensure_acl_entry(
    const wchar_t *path,
    PSID sid,
    ACCESS_MASK mask,
    int isDeny,
    int isDir
) {
    PACL oldDacl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    wchar_t *mutablePath = dup_wstr(path);
    if (!mutablePath) return ERROR_OUTOFMEMORY;

    DWORD status = GetNamedSecurityInfoW(
        mutablePath,
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION,
        NULL,
        NULL,
        &oldDacl,
        NULL,
        &sd
    );
    if (status != ERROR_SUCCESS) {
        free(mutablePath);
        return status;
    }

    if (dacl_has_matching_ace(oldDacl, sid, mask, isDeny, isDir)) {
        if (sd) LocalFree(sd);
        free(mutablePath);
        return ERROR_SUCCESS;
    }

    EXPLICIT_ACCESS_W ea;
    ZeroMemory(&ea, sizeof(ea));
    ea.grfAccessPermissions = mask;
    ea.grfAccessMode = isDeny ? DENY_ACCESS : GRANT_ACCESS;
    ea.grfInheritance = isDir ? (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) : NO_INHERITANCE;
    ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    ea.Trustee.ptstrName = (LPWSTR)sid;

    PACL newDacl = NULL;
    status = SetEntriesInAclW(1, &ea, oldDacl, &newDacl);
    if (status == ERROR_SUCCESS && newDacl) {
        status = SetNamedSecurityInfoW(
            mutablePath,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            NULL,
            NULL,
            newDacl,
            NULL
        );
        LocalFree(newDacl);
    }

    if (sd) LocalFree(sd);
    free(mutablePath);
    return status;
}

/* -------------------------------------------------------------------------- */
/* AppContainer Profile & Capability Helpers                                  */
/* -------------------------------------------------------------------------- */

static HRESULT create_or_derive_appcontainer(
    const wchar_t *profileName,
    const wchar_t *displayName,
    const wchar_t *description,
    PSID *outSid
) {
    *outSid = NULL;
    HRESULT hr = CreateAppContainerProfile(profileName, displayName, description, NULL, 0, outSid);
    if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
        hr = DeriveAppContainerSidFromAppContainerName(profileName, outSid);
    }
    return hr;
}

static PSID derive_named_capability_sid(const wchar_t *capName) {
    HMODULE hMod = GetModuleHandleW(L"kernelbase.dll");
    if (!hMod) hMod = LoadLibraryW(L"kernelbase.dll");
    PFN_DeriveCapabilitySidsFromName pfn = NULL;
    if (hMod) {
        pfn = (PFN_DeriveCapabilitySidsFromName)(void *)GetProcAddress(hMod, "DeriveCapabilitySidsFromName");
    }
    if (!pfn) {
        HMODULE hAdv = GetModuleHandleW(L"advapi32.dll");
        if (!hAdv) hAdv = LoadLibraryW(L"advapi32.dll");
        if (hAdv) {
            pfn = (PFN_DeriveCapabilitySidsFromName)(void *)GetProcAddress(hAdv, "DeriveCapabilitySidsFromName");
        }
    }
    if (!pfn) return NULL;

    PSID *groupSids = NULL;
    DWORD groupCount = 0;
    PSID *capSids = NULL;
    DWORD capCount = 0;
    if (!pfn(capName, &groupSids, &groupCount, &capSids, &capCount)) {
        return NULL;
    }

    PSID copied = NULL;
    if (capCount > 0 && capSids && capSids[0] && IsValidSid(capSids[0])) {
        DWORD sidLen = GetLengthSid(capSids[0]);
        copied = (PSID)malloc(sidLen);
        if (copied && !CopySid(sidLen, copied, capSids[0])) {
            free(copied);
            copied = NULL;
        }
    }

    if (groupSids) {
        for (DWORD i = 0; i < groupCount; i++) {
            if (groupSids[i]) LocalFree(groupSids[i]);
        }
        LocalFree(groupSids);
    }
    if (capSids) {
        for (DWORD i = 0; i < capCount; i++) {
            if (capSids[i]) LocalFree(capSids[i]);
        }
        LocalFree(capSids);
    }
    return copied;
}

static void build_workspace_profile_name(const wchar_t *canonicalWorkspace, wchar_t outName[64]) {
    wchar_t *lower = dup_wstr(canonicalWorkspace);
    if (!lower) {
        swprintf(outName, 64, L"QuietAgent.WS.0000000000000000");
        return;
    }
    size_t wlen = wcslen(lower);
    if (wlen > 0) {
        CharLowerBuffW(lower, (DWORD)wlen);
    }
    int utf8Len = WideCharToMultiByte(CP_UTF8, 0, lower, -1, NULL, 0, NULL, NULL);
    uint8_t digest[32];
    memset(digest, 0, sizeof(digest));
    if (utf8Len > 1) {
        char *utf8 = (char *)malloc((size_t)utf8Len);
        if (utf8) {
            WideCharToMultiByte(CP_UTF8, 0, lower, -1, utf8, utf8Len, NULL, NULL);
            sha256_bytes((const uint8_t *)utf8, (size_t)(utf8Len - 1), digest);
            free(utf8);
        }
    }
    free(lower);

    swprintf(
        outName,
        64,
        L"QuietAgent.WS.%02x%02x%02x%02x%02x%02x%02x%02x",
        digest[0], digest[1], digest[2], digest[3],
        digest[4], digest[5], digest[6], digest[7]
    );
}

/* -------------------------------------------------------------------------- */
/* Environment Block Construction (Sorted UTF-16)                             */
/* -------------------------------------------------------------------------- */

typedef struct {
    wchar_t *key;
    wchar_t *entry; /* KEY=VALUE */
} EnvPair;

static int cmp_env_pair(const void *a, const void *b) {
    const EnvPair *pa = (const EnvPair *)a;
    const EnvPair *pb = (const EnvPair *)b;
    return _wcsicmp(pa->key, pb->key);
}

static void set_env_pair(EnvPair **arr, size_t *count, size_t *cap, const wchar_t *key, const wchar_t *val) {
    size_t keyLen = wcslen(key);
    size_t valLen = wcslen(val);
    wchar_t *entry = (wchar_t *)malloc((keyLen + 1 + valLen + 1) * sizeof(wchar_t));
    if (!entry) return;
    swprintf(entry, keyLen + 1 + valLen + 1, L"%ls=%ls", key, val);

    for (size_t i = 0; i < *count; i++) {
        if (_wcsicmp((*arr)[i].key, key) == 0) {
            free((*arr)[i].entry);
            (*arr)[i].entry = entry;
            return;
        }
    }
    if (*count == *cap) {
        size_t nextCap = (*cap == 0) ? 64 : (*cap * 2);
        EnvPair *next = (EnvPair *)realloc(*arr, nextCap * sizeof(EnvPair));
        if (!next) {
            free(entry);
            return;
        }
        *arr = next;
        *cap = nextCap;
    }
    (*arr)[*count].key = dup_wstr(key);
    (*arr)[*count].entry = entry;
    (*count)++;
}

static wchar_t *build_sandbox_env_block(
    const wchar_t *tmpDir,
    const wchar_t *homeDir,
    const wchar_t *appDataDir,
    const wchar_t *localAppDataDir,
    const wchar_t *npmCacheDir,
    const wchar_t *pipCacheDir,
    const wchar_t *uvCacheDir,
    int preserveHome
) {
    LPWCH rawEnv = GetEnvironmentStringsW();
    if (!rawEnv) return NULL;

    EnvPair *pairs = NULL;
    size_t count = 0;
    size_t cap = 0;

    for (const wchar_t *p = rawEnv; *p != L'\0'; p += wcslen(p) + 1) {
        /* Skip Windows internal drive CWD markers like =C:=C:\... */
        if (p[0] == L'=') continue;
        const wchar_t *eq = wcschr(p, L'=');
        if (!eq || eq == p) continue;
        size_t kLen = (size_t)(eq - p);
        wchar_t *key = (wchar_t *)malloc((kLen + 1) * sizeof(wchar_t));
        if (!key) continue;
        memcpy(key, p, kLen * sizeof(wchar_t));
        key[kLen] = L'\0';
        set_env_pair(&pairs, &count, &cap, key, eq + 1);
        free(key);
    }
    FreeEnvironmentStringsW(rawEnv);

    set_env_pair(&pairs, &count, &cap, L"TEMP", tmpDir);
    set_env_pair(&pairs, &count, &cap, L"TMP", tmpDir);
    set_env_pair(&pairs, &count, &cap, L"NPM_CONFIG_CACHE", npmCacheDir);
    set_env_pair(&pairs, &count, &cap, L"PIP_CACHE_DIR", pipCacheDir);
    set_env_pair(&pairs, &count, &cap, L"UV_CACHE_DIR", uvCacheDir);

    if (!preserveHome) {
        set_env_pair(&pairs, &count, &cap, L"HOME", homeDir);
        set_env_pair(&pairs, &count, &cap, L"USERPROFILE", homeDir);
        set_env_pair(&pairs, &count, &cap, L"APPDATA", appDataDir);
        set_env_pair(&pairs, &count, &cap, L"LOCALAPPDATA", localAppDataDir);
    }

    if (count > 1) {
        qsort(pairs, count, sizeof(EnvPair), cmp_env_pair);
    }

    size_t totalChars = 1; /* final NUL */
    for (size_t i = 0; i < count; i++) {
        totalChars += wcslen(pairs[i].entry) + 1;
    }
    if (totalChars == 1) totalChars = 2;

    wchar_t *block = (wchar_t *)calloc(totalChars, sizeof(wchar_t));
    if (block) {
        size_t pos = 0;
        for (size_t i = 0; i < count; i++) {
            size_t len = wcslen(pairs[i].entry);
            memcpy(block + pos, pairs[i].entry, (len + 1) * sizeof(wchar_t));
            pos += len + 1;
        }
        block[pos] = L'\0';
    }

    for (size_t i = 0; i < count; i++) {
        free(pairs[i].key);
        free(pairs[i].entry);
    }
    free(pairs);
    return block;
}

/* -------------------------------------------------------------------------- */
/* Process Launch inside AppContainer + Job Object                            */
/* -------------------------------------------------------------------------- */

static size_t collect_stdio_handles(HANDLE outHandles[3], HANDLE hIn, HANDLE hOut, HANDLE hErr) {
    HANDLE raw[3] = { hIn, hOut, hErr };
    size_t count = 0;
    for (int i = 0; i < 3; i++) {
        HANDLE h = raw[i];
        if (!h || h == INVALID_HANDLE_VALUE) continue;
        DWORD flags = 0;
        if (!GetHandleInformation(h, &flags)) continue;
        int dup = 0;
        for (size_t j = 0; j < count; j++) {
            if (outHandles[j] == h) {
                dup = 1;
                break;
            }
        }
        if (!dup) {
            SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            outHandles[count++] = h;
        }
    }
    return count;
}

static wchar_t *build_comspec_cmdline(const wchar_t *rawCommand) {
    wchar_t comspec[MAX_PATH + 32];
    DWORD n = GetEnvironmentVariableW(L"ComSpec", comspec, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
        UINT sysLen = GetSystemDirectoryW(comspec, MAX_PATH);
        if (sysLen > 0 && sysLen + 10 < MAX_PATH) {
            swprintf(comspec + sysLen, MAX_PATH - sysLen, L"\\cmd.exe");
        } else {
            swprintf(comspec, MAX_PATH, L"C:\\Windows\\System32\\cmd.exe");
        }
    }
    size_t total = wcslen(comspec) + wcslen(rawCommand) + 64;
    wchar_t *cmdLine = (wchar_t *)malloc(total * sizeof(wchar_t));
    if (!cmdLine) return NULL;
    swprintf(cmdLine, total, L"\"%ls\" /d /s /c \"%ls\"", comspec, rawCommand);
    return cmdLine;
}

static int launch_in_appcontainer(
    PSID appContainerSid,
    PSID_AND_ATTRIBUTES caps,
    DWORD capCount,
    const wchar_t *cmdLine,
    const wchar_t *cwd,
    wchar_t *envBlock,
    HANDLE hIn,
    HANDLE hOut,
    HANDLE hErr,
    DWORD *outExitCode,
    DWORD *outLastError
) {
    *outLastError = ERROR_SUCCESS;
    *outExitCode = 1;

    HANDLE hJob = CreateJobObjectW(NULL, NULL);
    if (!hJob) {
        *outLastError = GetLastError();
        return 0;
    }

    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
    ZeroMemory(&jeli, sizeof(jeli));
    jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
        *outLastError = GetLastError();
        CloseHandle(hJob);
        return 0;
    }

    HANDLE inheritHandles[3];
    size_t inheritCount = collect_stdio_handles(inheritHandles, hIn, hOut, hErr);
    DWORD attrCount = inheritCount > 0 ? 2 : 1;

    SIZE_T attrSize = 0;
    InitializeProcThreadAttributeList(NULL, attrCount, 0, &attrSize);
    LPPROC_THREAD_ATTRIBUTE_LIST attrList = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(attrSize);
    if (!attrList) {
        *outLastError = ERROR_OUTOFMEMORY;
        CloseHandle(hJob);
        return 0;
    }
    if (!InitializeProcThreadAttributeList(attrList, attrCount, 0, &attrSize)) {
        *outLastError = GetLastError();
        free(attrList);
        CloseHandle(hJob);
        return 0;
    }

    SECURITY_CAPABILITIES secCaps;
    ZeroMemory(&secCaps, sizeof(secCaps));
    secCaps.AppContainerSid = appContainerSid;
    secCaps.Capabilities = capCount > 0 ? caps : NULL;
    secCaps.CapabilityCount = capCount;

    if (!UpdateProcThreadAttribute(
            attrList,
            0,
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
            &secCaps,
            sizeof(secCaps),
            NULL,
            NULL)) {
        *outLastError = GetLastError();
        DeleteProcThreadAttributeList(attrList);
        free(attrList);
        CloseHandle(hJob);
        return 0;
    }

    if (inheritCount > 0) {
        if (!UpdateProcThreadAttribute(
                attrList,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inheritHandles,
                inheritCount * sizeof(HANDLE),
                NULL,
                NULL)) {
            *outLastError = GetLastError();
            DeleteProcThreadAttributeList(attrList);
            free(attrList);
            CloseHandle(hJob);
            return 0;
        }
    }

    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    si.lpAttributeList = attrList;
    if (inheritCount > 0) {
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = (hIn && hIn != INVALID_HANDLE_VALUE) ? hIn : NULL;
        si.StartupInfo.hStdOutput = (hOut && hOut != INVALID_HANDLE_VALUE) ? hOut : NULL;
        si.StartupInfo.hStdError = (hErr && hErr != INVALID_HANDLE_VALUE) ? hErr : NULL;
    }

    wchar_t *mutableCmdLine = dup_wstr(cmdLine);
    if (!mutableCmdLine) {
        *outLastError = ERROR_OUTOFMEMORY;
        DeleteProcThreadAttributeList(attrList);
        free(attrList);
        CloseHandle(hJob);
        return 0;
    }

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    DWORD creationFlags =
        CREATE_SUSPENDED |
        EXTENDED_STARTUPINFO_PRESENT |
        CREATE_NO_WINDOW |
        (envBlock ? CREATE_UNICODE_ENVIRONMENT : 0);

    BOOL created = CreateProcessW(
        NULL,
        mutableCmdLine,
        NULL,
        NULL,
        inheritCount > 0 ? TRUE : FALSE,
        creationFlags,
        envBlock,
        cwd,
        &si.StartupInfo,
        &pi
    );
    if (!created) {
        *outLastError = GetLastError();
        free(mutableCmdLine);
        DeleteProcThreadAttributeList(attrList);
        free(attrList);
        CloseHandle(hJob);
        return 0;
    }

    free(mutableCmdLine);
    DeleteProcThreadAttributeList(attrList);
    free(attrList);

    if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
        *outLastError = GetLastError();
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        CloseHandle(hJob);
        return 0;
    }

    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD exitCode = 1;
    GetExitCodeProcess(pi.hProcess, &exitCode);
    *outExitCode = exitCode;

    TerminateJobObject(hJob, exitCode);
    CloseHandle(pi.hProcess);
    CloseHandle(hJob);
    return 1;
}

/* -------------------------------------------------------------------------- */
/* --probe Self-Test                                                          */
/* -------------------------------------------------------------------------- */

static int run_probe(void) {
    PSID acSid = NULL;
    HRESULT hr = create_or_derive_appcontainer(
        PROBE_PROFILE_NAME,
        L"Quiet Agent Sandbox Probe",
        L"Lightweight verification probe for Quiet Agent AppContainer",
        &acSid
    );
    if (FAILED(hr) || !acSid) {
        print_win32_error(L"CreateAppContainerProfile/DeriveAppContainerSidFromAppContainerName failed", (DWORD)hr);
        return 1;
    }

    /* Verify network capability SID conversion */
    PSID netInetSid = NULL;
    PSID netPrivSid = NULL;
    int netOk =
        ConvertStringSidToSidW(L"S-1-15-3-1", &netInetSid) &&
        ConvertStringSidToSidW(L"S-1-15-3-3", &netPrivSid);
    if (netInetSid) LocalFree(netInetSid);
    if (netPrivSid) LocalFree(netPrivSid);

    PSID namedCapSid = derive_named_capability_sid(TOOLCHAIN_CAPABILITY_NAME);
    int namedCapSupported = namedCapSid != NULL ? 1 : 0;

    wchar_t *cmdLine = build_comspec_cmdline(L"echo ok");
    if (!cmdLine) {
        if (namedCapSid) free(namedCapSid);
        FreeSid(acSid);
        fwprintf(stderr, L"[win-sandbox] Failed to build probe command line\n");
        return 1;
    }

    wchar_t cwd[MAX_PATH + 1];
    if (GetCurrentDirectoryW(MAX_PATH, cwd) == 0) {
        swprintf(cwd, MAX_PATH, L"C:\\");
    }

    SECURITY_ATTRIBUTES sa;
    ZeroMemory(&sa, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE hRead = NULL;
    HANDLE hWrite = NULL;
    if (!CreatePipe(&hRead, &hWrite, &sa, 0)) {
        print_win32_error(L"CreatePipe failed during probe", GetLastError());
        free(cmdLine);
        if (namedCapSid) free(namedCapSid);
        FreeSid(acSid);
        return 1;
    }
    SetHandleInformation(hRead, HANDLE_FLAG_INHERIT, 0);

    SID_AND_ATTRIBUTES cap;
    ZeroMemory(&cap, sizeof(cap));
    DWORD capCount = 0;
    if (namedCapSid) {
        cap.Sid = namedCapSid;
        cap.Attributes = SE_GROUP_ENABLED;
        capCount = 1;
    }

    DWORD exitCode = 1;
    DWORD lastErr = ERROR_SUCCESS;
    int launched = launch_in_appcontainer(
        acSid,
        capCount > 0 ? &cap : NULL,
        capCount,
        cmdLine,
        cwd,
        NULL,
        NULL,
        hWrite,
        hWrite,
        &exitCode,
        &lastErr
    );

    if (!launched && capCount > 0 && lastErr == ERROR_INVALID_PARAMETER) {
        namedCapSupported = 0;
        launched = launch_in_appcontainer(
            acSid,
            NULL,
            0,
            cmdLine,
            cwd,
            NULL,
            NULL,
            hWrite,
            hWrite,
            &exitCode,
            &lastErr
        );
    }

    CloseHandle(hWrite);

    char outBuf[512];
    DWORD totalRead = 0;
    for (;;) {
        DWORD chunk = 0;
        if (totalRead >= sizeof(outBuf) - 1) break;
        if (!ReadFile(hRead, outBuf + totalRead, (DWORD)(sizeof(outBuf) - 1 - totalRead), &chunk, NULL) || chunk == 0) {
            break;
        }
        totalRead += chunk;
    }
    outBuf[totalRead] = '\0';
    CloseHandle(hRead);

    free(cmdLine);
    if (namedCapSid) free(namedCapSid);
    FreeSid(acSid);

    if (!launched) {
        print_win32_error(L"AppContainer probe CreateProcessW failed", lastErr);
        return 1;
    }
    if (exitCode != 0 || strstr(outBuf, "ok") == NULL) {
        fwprintf(stderr, L"[win-sandbox] AppContainer probe child exited with %lu\n", (unsigned long)exitCode);
        return 1;
    }

    printf(
        "ok\n"
        "backend=appcontainer\n"
        "network_isolation=%d\n"
        "job_isolation=1\n"
        "read_isolation=1\n"
        "named_cap=%d\n",
        netOk ? 1 : 0,
        namedCapSupported
    );
    return 0;
}

/* -------------------------------------------------------------------------- */
/* Main Entrypoint                                                            */
/* -------------------------------------------------------------------------- */

int main(void) {
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) {
        print_win32_error(L"CommandLineToArgvW failed", GetLastError());
        return 1;
    }

    if (argc >= 2 && wcscmp(argv[1], L"--version") == 0) {
        printf("quiet-sandbox-win %s\n", SANDBOX_HELPER_VERSION);
        LocalFree(argv);
        return 0;
    }

    if (argc >= 2 && wcscmp(argv[1], L"--probe") == 0) {
        int rc = run_probe();
        LocalFree(argv);
        return rc;
    }

    const wchar_t *workspaceArg = NULL;
    int allowNetwork = 0;
    int preserveHome = 0;

    const wchar_t **roDirs = NULL;
    size_t roCount = 0;
    size_t roCap = 0;

    const wchar_t **denyPaths = NULL;
    size_t denyCount = 0;
    size_t denyCap = 0;

    int cmdStartIdx = -1;

    for (int i = 1; i < argc; i++) {
        if (wcscmp(argv[i], L"--") == 0) {
            cmdStartIdx = i + 1;
            break;
        } else if (wcscmp(argv[i], L"--workspace") == 0 && i + 1 < argc) {
            workspaceArg = argv[++i];
        } else if (wcscmp(argv[i], L"--allow-network") == 0) {
            allowNetwork = 1;
        } else if (wcscmp(argv[i], L"--preserve-home") == 0) {
            preserveHome = 1;
        } else if (wcscmp(argv[i], L"--ro-dir") == 0 && i + 1 < argc) {
            if (roCount == roCap) {
                size_t next = roCap == 0 ? 16 : roCap * 2;
                const wchar_t **tmp = (const wchar_t **)realloc((void *)roDirs, next * sizeof(wchar_t *));
                if (!tmp) { LocalFree(argv); return 1; }
                roDirs = tmp;
                roCap = next;
            }
            roDirs[roCount++] = argv[++i];
        } else if (wcscmp(argv[i], L"--deny-path") == 0 && i + 1 < argc) {
            if (denyCount == denyCap) {
                size_t next = denyCap == 0 ? 16 : denyCap * 2;
                const wchar_t **tmp = (const wchar_t **)realloc((void *)denyPaths, next * sizeof(wchar_t *));
                if (!tmp) { LocalFree(argv); return 1; }
                denyPaths = tmp;
                denyCap = next;
            }
            denyPaths[denyCount++] = argv[++i];
        } else {
            fwprintf(stderr, L"[win-sandbox] Unknown or incomplete argument: %ls\n", argv[i]);
            free((void *)roDirs);
            free((void *)denyPaths);
            LocalFree(argv);
            return 2;
        }
    }

    if (!workspaceArg || cmdStartIdx < 0 || cmdStartIdx >= argc) {
        fwprintf(stderr, L"[win-sandbox] Usage: quiet-sandbox-win --workspace <path> [options] -- <command>\n");
        free((void *)roDirs);
        free((void *)denyPaths);
        LocalFree(argv);
        return 2;
    }

    /* Reconstruct command string after -- (normally a single argv element from Node spawn) */
    size_t rawCmdLen = 1;
    for (int i = cmdStartIdx; i < argc; i++) {
        rawCmdLen += wcslen(argv[i]) + 1;
    }
    wchar_t *rawCommand = (wchar_t *)calloc(rawCmdLen, sizeof(wchar_t));
    if (!rawCommand) {
        free((void *)roDirs);
        free((void *)denyPaths);
        LocalFree(argv);
        return 1;
    }
    for (int i = cmdStartIdx; i < argc; i++) {
        if (i > cmdStartIdx) wcscat(rawCommand, L" ");
        wcscat(rawCommand, argv[i]);
    }

    wchar_t *canonicalWorkspace = canonicalize_existing_path(workspaceArg);
    if (!canonicalWorkspace) {
        print_win32_error(L"Workspace path does not exist or cannot be resolved", GetLastError());
        free(rawCommand);
        free((void *)roDirs);
        free((void *)denyPaths);
        LocalFree(argv);
        return 1;
    }

    if (!check_volume_supports_acls(canonicalWorkspace)) {
        fwprintf(stderr, L"[win-sandbox] Workspace volume does not support NTFS ACLs (FILE_PERSISTENT_ACLS)\n");
        free(canonicalWorkspace);
        free(rawCommand);
        free((void *)roDirs);
        free((void *)denyPaths);
        LocalFree(argv);
        return 125;
    }

    wchar_t profileName[64];
    build_workspace_profile_name(canonicalWorkspace, profileName);

    PSID acSid = NULL;
    HRESULT hr = create_or_derive_appcontainer(
        profileName,
        L"Quiet Agent Workspace Sandbox",
        L"Isolated AppContainer sandbox for Quiet Agent workspace commands",
        &acSid
    );
    if (FAILED(hr) || !acSid) {
        print_win32_error(L"Failed to create/derive workspace AppContainer profile", (DWORD)hr);
        free(canonicalWorkspace);
        free(rawCommand);
        free((void *)roDirs);
        free((void *)denyPaths);
        LocalFree(argv);
        return 1;
    }

    /* 1. Grant Modify RW (explicitly NO WRITE_DAC / WRITE_OWNER) on workspaceRoot */
    const ACCESS_MASK wsWriteMask =
        FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE | FILE_DELETE_CHILD;
    DWORD aclErr = ensure_acl_entry(canonicalWorkspace, acSid, wsWriteMask, 0, 1);
    if (aclErr != ERROR_SUCCESS) {
        print_win32_error(L"Failed to grant workspace NTFS ACL for AppContainer", aclErr);
        FreeSid(acSid);
        free(canonicalWorkspace);
        free(rawCommand);
        free((void *)roDirs);
        free((void *)denyPaths);
        LocalFree(argv);
        return 1;
    }

    /* 2. Apply explicit DENY_ACCESS ACEs for sensitive paths when workspace encloses home */
    for (size_t i = 0; i < denyCount; i++) {
        DWORD attrs = GetFileAttributesW(denyPaths[i]);
        if (attrs == INVALID_FILE_ATTRIBUTES) continue;
        int isDir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
        DWORD denyErr = ensure_acl_entry(denyPaths[i], acSid, FILE_ALL_ACCESS, 1, isDir);
        if (denyErr != ERROR_SUCCESS) {
            print_win32_error(L"Failed to apply deny ACL on sensitive path", denyErr);
            FreeSid(acSid);
            free(canonicalWorkspace);
            free(rawCommand);
            free((void *)roDirs);
            free((void *)denyPaths);
            LocalFree(argv);
            return 1;
        }
    }

    /* 3. Grant Read+Execute to safe developer toolchain directories */
    PSID toolchainCapSid = derive_named_capability_sid(TOOLCHAIN_CAPABILITY_NAME);
    PSID roTargetSid = toolchainCapSid ? toolchainCapSid : acSid;
    const ACCESS_MASK roMask = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;

    for (size_t i = 0; i < roCount; i++) {
        DWORD attrs = GetFileAttributesW(roDirs[i]);
        if (attrs == INVALID_FILE_ATTRIBUTES) continue;
        int isDir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
        (void)ensure_acl_entry(roDirs[i], roTargetSid, roMask, 0, isDir);
    }

    /* 4. Prepare ephemeral per-run AppContainer temp/home directory */
    wchar_t *sidStr = NULL;
    PWSTR acFolderRaw = NULL;
    wchar_t acRootBuf[MAX_PATH + 64];
    acRootBuf[0] = L'\0';

    if (ConvertSidToStringSidW(acSid, &sidStr)) {
        if (SUCCEEDED(GetAppContainerFolderPath(sidStr, &acFolderRaw)) && acFolderRaw) {
            wcsncpy(acRootBuf, acFolderRaw, MAX_PATH + 63);
            acRootBuf[MAX_PATH + 63] = L'\0';
            CoTaskMemFree(acFolderRaw);
        }
        LocalFree(sidStr);
    }

    if (acRootBuf[0] == L'\0') {
        wchar_t tempBase[MAX_PATH];
        DWORD tLen = GetTempPathW(MAX_PATH, tempBase);
        if (tLen == 0 || tLen >= MAX_PATH) {
            swprintf(tempBase, MAX_PATH, L"%ls\\.quiet-tmp\\", canonicalWorkspace);
        }
        const wchar_t *hashSuffix = wcsrchr(profileName, L'.');
        swprintf(
            acRootBuf,
            MAX_PATH + 64,
            L"%lsquiet-agent-ac\\%ls",
            tempBase,
            hashSuffix ? hashSuffix + 1 : L"default"
        );
        ensure_dir_recursive(acRootBuf);
        (void)ensure_acl_entry(acRootBuf, acSid, wsWriteMask, 0, 1);
    }

    wchar_t runDir[MAX_PATH + 128];
    swprintf(
        runDir,
        MAX_PATH + 128,
        L"%ls\\qa-run-%lu-%llu",
        acRootBuf,
        (unsigned long)GetCurrentProcessId(),
        (unsigned long long)GetTickCount64()
    );

    wchar_t tmpDir[MAX_PATH + 160];
    wchar_t homeDir[MAX_PATH + 160];
    wchar_t appDataDir[MAX_PATH + 160];
    wchar_t localAppDataDir[MAX_PATH + 160];
    wchar_t npmCacheDir[MAX_PATH + 180];
    wchar_t pipCacheDir[MAX_PATH + 180];
    wchar_t uvCacheDir[MAX_PATH + 180];

    swprintf(tmpDir, MAX_PATH + 160, L"%ls\\tmp", runDir);
    swprintf(homeDir, MAX_PATH + 160, L"%ls\\home", runDir);
    swprintf(appDataDir, MAX_PATH + 160, L"%ls\\appdata", runDir);
    swprintf(localAppDataDir, MAX_PATH + 160, L"%ls\\localappdata", runDir);
    swprintf(npmCacheDir, MAX_PATH + 180, L"%ls\\tmp\\npm-cache", runDir);
    swprintf(pipCacheDir, MAX_PATH + 180, L"%ls\\tmp\\pip-cache", runDir);
    swprintf(uvCacheDir, MAX_PATH + 180, L"%ls\\tmp\\uv-cache", runDir);

    ensure_dir_recursive(runDir);
    ensure_dir_recursive(tmpDir);
    ensure_dir_recursive(homeDir);
    ensure_dir_recursive(appDataDir);
    ensure_dir_recursive(localAppDataDir);
    ensure_dir_recursive(npmCacheDir);
    ensure_dir_recursive(pipCacheDir);
    ensure_dir_recursive(uvCacheDir);

    wchar_t *envBlock = build_sandbox_env_block(
        tmpDir,
        homeDir,
        appDataDir,
        localAppDataDir,
        npmCacheDir,
        pipCacheDir,
        uvCacheDir,
        preserveHome
    );

    /* 5. Build capability list (network only if --allow-network) */
    SID_AND_ATTRIBUTES capList[4];
    DWORD capCount = 0;
    PSID netInetSid = NULL;
    PSID netPrivSid = NULL;

    if (allowNetwork) {
        if (ConvertStringSidToSidW(L"S-1-15-3-1", &netInetSid) && netInetSid) {
            capList[capCount].Sid = netInetSid;
            capList[capCount].Attributes = SE_GROUP_ENABLED;
            capCount++;
        }
        if (ConvertStringSidToSidW(L"S-1-15-3-3", &netPrivSid) && netPrivSid) {
            capList[capCount].Sid = netPrivSid;
            capList[capCount].Attributes = SE_GROUP_ENABLED;
            capCount++;
        }
    }
    DWORD toolchainCapIdx = (DWORD)-1;
    if (toolchainCapSid) {
        toolchainCapIdx = capCount;
        capList[capCount].Sid = toolchainCapSid;
        capList[capCount].Attributes = SE_GROUP_ENABLED;
        capCount++;
    }

    /* 6. Build UTF-8 cmd.exe command line and launch */
    size_t fullRawLen = wcslen(rawCommand) + 32;
    wchar_t *utf8Cmd = (wchar_t *)malloc(fullRawLen * sizeof(wchar_t));
    wchar_t *cmdLine = NULL;
    if (utf8Cmd) {
        swprintf(utf8Cmd, fullRawLen, L"chcp 65001 >nul 2>&1 & %ls", rawCommand);
        cmdLine = build_comspec_cmdline(utf8Cmd);
        free(utf8Cmd);
    }

    DWORD exitCode = 1;
    DWORD lastErr = ERROR_SUCCESS;
    int launched = 0;

    if (cmdLine) {
        HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
        HANDLE hOut = GetStdHandle(STD_OUTPUT_HANDLE);
        HANDLE hErr = GetStdHandle(STD_ERROR_HANDLE);

        launched = launch_in_appcontainer(
            acSid,
            capCount > 0 ? capList : NULL,
            capCount,
            cmdLine,
            canonicalWorkspace,
            envBlock,
            hIn,
            hOut,
            hErr,
            &exitCode,
            &lastErr
        );

        /* Fallback if named toolchain capability SID is rejected by host OS */
        if (!launched && toolchainCapSid && lastErr == ERROR_INVALID_PARAMETER) {
            for (size_t i = 0; i < roCount; i++) {
                DWORD attrs = GetFileAttributesW(roDirs[i]);
                if (attrs == INVALID_FILE_ATTRIBUTES) continue;
                int isDir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
                (void)ensure_acl_entry(roDirs[i], acSid, roMask, 0, isDir);
            }
            if (toolchainCapIdx != (DWORD)-1 && toolchainCapIdx < capCount) {
                for (DWORD j = toolchainCapIdx + 1; j < capCount; j++) {
                    capList[j - 1] = capList[j];
                }
                capCount--;
            }
            launched = launch_in_appcontainer(
                acSid,
                capCount > 0 ? capList : NULL,
                capCount,
                cmdLine,
                canonicalWorkspace,
                envBlock,
                hIn,
                hOut,
                hErr,
                &exitCode,
                &lastErr
            );
        }
        free(cmdLine);
    }

    if (!launched) {
        print_win32_error(L"Failed to launch sandboxed process in AppContainer", lastErr);
        exitCode = 126;
    }

    remove_dir_recursive_best_effort(runDir);
    if (netInetSid) LocalFree(netInetSid);
    if (netPrivSid) LocalFree(netPrivSid);
    if (toolchainCapSid) free(toolchainCapSid);
    if (envBlock) free(envBlock);
    FreeSid(acSid);
    free(canonicalWorkspace);
    free(rawCommand);
    free((void *)roDirs);
    free((void *)denyPaths);
    LocalFree(argv);

    return (int)exitCode;
}
