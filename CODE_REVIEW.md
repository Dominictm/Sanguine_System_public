# Code Review Report — Sanguine System (web/)

**Date:** 2026-12-14  
**Scope:** Full backend (server.js, routes/*, lib/*) + frontend scripts (public/scripts/*)  
**Severity Levels:** 🔴 Critical | 🟠 High | 🟡 Medium | 🟢 Low | 🔵 Info

---

## Executive Summary

The codebase is a feature-rich Vampire: The Masquerade campaign management tool with AI generation, multi-city support, character sheets, chronicles, and a complex frontend. It demonstrates solid architectural decisions (modular routes, DI factories, unified error handling, atomic file writes) but has accumulated technical debt across security, maintainability, performance, and correctness dimensions.

**Total Issues Found:** 47  
- 🔴 Critical: 4  
- 🟠 High: 11  
- 🟡 Medium: 18  
- 🟢 Low: 10  
- 🔵 Info: 4

---

## 🔴 Critical Issues

### C1. CSRF Protection Bypass via Missing Origin Check on GET Mutations
**File:** `server.js` (lines 158–180)  
The origin-check middleware only blocks `POST`/`PUT`/`DELETE`/`PATCH`. However, several routes use `GET` for state-changing operations:
- `GET /api/restart` (line 378) — restarts the server
- `GET /api/backup/*` endpoints — trigger backup operations
- `GET /api/tools/*` — various maintenance operations

**Impact:** An attacker can craft a malicious link that, when clicked by an authenticated admin, triggers server restart or backup operations.

**Fix:** Apply origin check to all mutating endpoints regardless of HTTP method, or explicitly protect known dangerous GET endpoints.

---

### C2. Path Traversal in ZIP Import (`/api/import/characters/zip`)
**File:** `routes/characters.js` (lines 416–597)  
The ZIP import validates entry names against `..` and absolute paths (line 445), but **does not validate the destination path after `path.join()`** when `isRename` is true. The `destRel` construction (lines 530–536) only handles specific known filenames; a maliciously crafted ZIP with entries like `../../etc/passwd` could escape the target directory.

**Code at risk:**
```javascript
const destPath = path.join(destBase, destRel);
// Line 539 check: path.resolve(destPath).startsWith(path.resolve(destBase) + path.sep)
```
The check at line 539 is **after** `destRel` is computed, but `destRel` for non-standard files (not card/sheet/art/belongings/journal) falls through unchanged from the archive (line 528: `let destRel = rel;`).

**Impact:** Arbitrary file write outside the city directory.

**Fix:** Validate `destRel` for *all* entries against path traversal before joining; reject any entry not matching expected subpaths.

---

### C3. SQL Injection Equivalent in `parseCharacter`/`parseLocation` Regex Usage
**Files:** `lib/parsers/character.js`, `lib/parsers/location.js` (used throughout)  
User-controlled data (character names, clan names, location titles) is directly interpolated into regex patterns without escaping in multiple places:
- `routes/characters.js` line 659: `/^(#\s+[^\wЀ-ӿ]*)([\wЀ-ӿ].+)$/m` — name in H1
- `lib/db.js` line 747: `new RegExp(`^(\|\\s*\\*\\*${escaped}[^*]*\*\\*\s*\|\s*)[^|]*(\|)`, 'm')` — `escaped` uses `replace(/[.*+?^${}()|[\]\\]/g, '\\$&')` which is correct, **but** similar patterns elsewhere may miss escaping.

**Impact:** ReDoS or incorrect parsing if a character name contains regex metacharacters (e.g., `.*`, `[`, `]`, `(`).

**Fix:** Audit all `new RegExp()` constructions with user data; ensure `escapeRegExp` helper is used consistently.

---

### C4. No Authentication / Authorization on Destructive Operations
**File:** `server.js` (lines 98, 151–156)  
The server binds to `127.0.0.1` by default (line 98), but **if `HOST=0.0.0.0` is set** (documented for tablet use at gaming table), **all 196 routes including 20 DELETE endpoints** (city deletion, character deletion, chronicle deletion, etc.) become accessible **without any authentication, CORS, or Host validation** beyond the origin check (which only blocks cross-origin, not unauthenticated same-origin).

**Comment at lines 93–97** explicitly documents this as a known issue (A1).

**Impact:** Full data destruction capability for anyone on the same network.

**Fix:** Implement token-based auth (even simple shared secret) for mutating endpoints when not on loopback; require explicit opt-in with warning.

---

## 🟠 High Issues

### H1. In-Memory Rate Limiter Not Cluster-Safe
**File:** `lib/http.js` (lines 99–131)  
`_aiCallLog` is a `Map` in process memory. If the app runs behind a load balancer or with multiple Node processes (PM2 cluster mode), each process has its own counter, allowing `N × 20` requests/minute.

**Impact:** Provider quota exhaustion, unexpected 429s for users.

**Fix:** Use Redis or a shared store for rate limiting; document single-process assumption.

---

### H2. `writeFileAtomic` Rename Retry Loop Can Hang Indefinitely
**File:** `lib/db.js` (lines 62–72)  
`_RENAME_MAX_ATTEMPTS = 600` with backoff up to 15ms + jitter. On Windows, if a reader (AV, indexer, parallel GET) holds the file continuously, the loop runs for ~5–6 seconds then throws. **However**, the mutex (`withFileLock`) only serializes *writes*; readers are not blocked.

**Impact:** Under heavy read load (CI, antivirus), writes can fail with "file held by reader" after 6s, causing 500 errors.

**Fix:** Reduce max attempts; add a hard timeout; consider `fs.copyFile` + `fs.unlink` fallback on Windows.

---

### H3. Cache Invalidation Race Condition
**File:** `lib/db.js` (lines 87–137)  
`_unifiedCache` is a plain object. `invalidateChars(city)` deletes keys, but concurrent `getAllCharacters(city)` calls can:
1. Both miss cache
2. Both start loading
3. First finishes, sets cache
4. Second finishes, overwrites cache with stale data (if filesystem changed between their reads)

**Impact:** Stale character data served after mutations.

**Fix:** Use a per-city mutex for cache population (double-checked locking), or add a version counter incremented on invalidation.

---

### H4. `genTextWithRetry` Fallback Chain Can Leak Provider Keys in Logs
**File:** `lib/ai/retry.js` (lines 122–133)  
When Claude fails, fallback tries OpenAI then OpenRouter. The `tried` array captures full error objects (`fe`) which may contain `providerBody` with API keys. `withFallbackDetails` (lib/ai/errors.js line 309) scrubs secrets, but **only when called** — if the error is thrown elsewhere before classification, keys may leak.

**Impact:** API keys in server logs / error responses.

**Fix:** Ensure `classifyAiError` / `scrubSecrets` runs on *all* provider errors at the earliest catch point.

---

### H5. `validateImageUpload` / `validateAudioUpload` Don't Enforce Size Limits
**File:** `lib/http.js` (lines 72–96, 184–208)  
Only magic bytes and extension are checked. A 500MB valid JPEG passes validation, then `express.json({ limit: '20mb' })` rejects it — but **`/api/audio` uses 30mb limit** (server.js line 226) and **thumbnails** have no limit.

**Impact:** DoS via large file uploads consuming memory/disk before rejection.

**Fix:** Add `buf.length > MAX_SIZE` check in validators; enforce per-endpoint limits.

---

### H6. `reqCity` Defaults to First City — Silent Wrong-City Operations
**File:** `lib/db.js` (lines 29–32)  
```javascript
const reqCity = req => {
  const c = (req.query && req.query.city) || DEFAULT_CITY;
  return /^[a-z0-9_]+$/.test(c) ? c : DEFAULT_CITY;
};
```
If `?city=invalid` or missing, silently falls back to `DEFAULT_CITY` (first alphabetical city). No 400, no warning.

**Impact:** Users/editors accidentally modify wrong city; hard to debug.

**Fix:** Return 400 if `city` param provided but invalid; require explicit city for multi-city setups.

---

### H7. `generateWithClaimCheck` Retry Logic Duplicated Across Routes
**Files:** `routes/generation.js`, `routes/characters.js`, `routes/modules/*.js`  
Each route reimplements: validate → generate → retry once → validate → save. The `generateWithClaimCheck` helper (lib/ability-claims.js) exists but **not all routes use it consistently** (e.g., `generate-appearance` has custom logic).

**Impact:** Inconsistent retry behavior, bug fixes not propagated, testing burden.

**Fix:** Centralize all generation flows through a single `generateAndSave` utility with configurable validators, retries, and post-save hooks.

---

### H8. `canon-check` Endpoint Makes HTTP Call to Self — Circular Dependency Risk
**File:** `routes/generation.js` (lines 609–622, 645–663, 876–895)  
```javascript
const canonRes = await fetch(`http://127.0.0.1:${process.env.PORT || 4295}/api/canon-check`, ...)
```
This works only in single-process mode. In tests (which start server on random port) or clustered deployments, this breaks.

**Impact:** Canon-check silently fails in non-standard deployments; tests may flake.

**Fix:** Call the canon-check logic directly (extract to shared function) instead of HTTP self-call.

---

### H9. `LLAMA_CPP` Manager Spawns Processes Without Cleanup Guarantee
**File:** `lib/llamacpp/manager.js` (not fully read, but referenced in server.js line 61)  
`llamaManager.generate()` starts `llama-server` subprocess. If the Node process crashes or is killed (SIGKILL), the child process may survive as orphan.

**Impact:** Accumulated `llama-server` processes consuming GPU/VRAM.

**Fix:** Use `child_process.spawn` with `detached: false` (default), register `process.on('exit', () => child.kill())`, and implement a PID file / lock to detect and clean orphans on startup.

---

### H10. No Input Sanitization on Markdown Content Written to Disk
**Files:** `routes/characters.js` (line 669), `routes/locations.js`, `routes/chronicles.js`  
User-provided markdown (biography, description, notes) is written directly to `.md` files. While the frontend renders it safely, **if these files are ever served raw or processed by a markdown parser with HTML enabled**, XSS is possible.

**Impact:** Stored XSS if rendering pipeline changes; potential parser injection.

**Fix:** Sanitize on write (strip raw HTML, script tags) or use a safe markdown renderer (marked with `sanitize: true`).

---

### H11. `migrations` Run Automatically on Read — Silent Data Mutation
**File:** `lib/migrations.js` (referenced in server.js line 24)  
`runMigrations()` is called during parsing. Migrations **modify files in place** (e.g., 004, 005, 011, 013). This happens silently during GET requests.

**Impact:** GET requests mutate data; backups capture migrated state; concurrent reads may see inconsistent state.

**Fix:** Migrations should be explicit CLI/admin action, not automatic on read. Or at minimum, log every migration run with timestamp.

---

## 🟡 Medium Issues

### M1. `server.js` — 1400+ Lines, Multiple Responsibilities
**File:** `server.js`  
Combines: HTTP setup, AI provider config, sheet generation, OAuth, mock provider, route mounting, background validation, restart endpoint.

**Impact:** Hard to test, modify, and reason about; changes risk unrelated breakage.

**Fix:** Split into `app.js` (Express setup), `ai-providers.js`, `sheet-service.js`, `oauth-service.js`, keep `server.js` as thin entry point.

---

### M2. Duplicate Slug Validation Logic
**Files:** `lib/validate.js` (lines 13–55), `routes/characters.js` (line 377), `routes/cities.js`, `routes/locations.js`  
`assertCitySlug`, `assertCharSlug`, `assertModSlug`, `assertLocSlug` exist but **routes often inline regex checks** instead of using validators.

**Impact:** Inconsistent validation; fixes not propagated.

**Fix:** Enforce `router.param('citySlug', validate.param('citySlug', validate.assertCitySlug))` pattern everywhere.

---

### M3. `getAllCharacters` Loads Full Card Content (`char.raw`) for Every Character
**File:** `lib/db.js` (line 171)  
```javascript
char.raw = content; // полное содержимое карточки — источник для экспорта/импорта
```
This loads entire markdown (potentially 50KB+) for *every* character on every list call (dashboard, graph, search).

**Impact:** High memory/IO for cities with 100+ characters.

**Fix:** Make `raw` optional (lazy-load on demand); add `getAllCharactersLight` (already exists as `getGraphCharacters` but not used consistently).

---

### M4. `parseCharacter` Called Twice for Same Card in `getAllCharacters`
**File:** `lib/db.js` (lines 166, 197)  
`loadOne` calls `parseCharacter`; then `perLineage` map calls it again for each entry. Actually wait — looking again: line 166 parses once per character, line 197 is the `Promise.all` of `loadOne` results. So it's once per character. But `getGraphCharacters` (line 217) parses again without cache sharing.

**Impact:** Double parsing when both caches are cold.

**Fix:** Share parsed results between `chars` and `charsLight` views, or have `getGraphCharacters` read from `chars` cache and strip fields.

---

### M5. Hardcoded `PORT = 4295` in Multiple Places
**Files:** `server.js` (line 92), `routes/generation.js` (lines 609, 645, 876, 879, 959), `lib/ai/retry.js` (implicit via `process.env.PORT`)  
Self-calls to `http://127.0.0.1:4295` assume fixed port.

**Impact:** Breaks if port changed via env; breaks in parallel test runs.

**Fix:** Use `req.app.get('port')` or pass port via DI; for self-calls, call internal function directly (see H8).

---

### M6. `aiRateLimit` Uses `req.ip` — Unreliable Behind Proxy
**File:** `lib/http.js` (line 108)  
`req.ip` returns `::1` or proxy IP if `trust proxy` not set. Server explicitly avoids `trust proxy` (server.js line 148).

**Impact:** All proxied requests share same rate limit bucket.

**Fix:** If proxy support needed, enable `trust proxy` and use `req.headers['x-forwarded-for']`; otherwise document localhost-only assumption.

---

### M7. `writeFileAtomic` Creates Temp Files in Same Directory — Cleanup on Crash
**File:** `lib/db.js` (lines 73–84)  
Temp file: `.${basename}.${pid}.${timestamp}.tmp`. If process crashes between write and rename, temp files accumulate.

**Impact:** Disk pollution; potential confusion if temp files match glob patterns.

**Fix:** Use `os.tmpdir()` for temp files; add startup cleanup of stale `.*.tmp` files in city directories.

---

### M8. `validateImportUpload` Allows `.txt`, `.yaml`, `.yml` Without Magic Bytes
**File:** `lib/http.js` (lines 225–230)  
```javascript
md:   null,
json: null,
txt:  null,
yaml: null,
yml:  null,
```
Text-based formats skip magic byte validation. A `.txt` file containing HTML/JS could be uploaded and served via `express.static`.

**Impact:** XSS if imported file served directly.

**Fix:** For text formats, validate content (e.g., ensure `.md` is valid markdown, `.json` parses); serve with `Content-Type: text/plain; charset=utf-8` and `X-Content-Type-Options: nosniff`.

---

### M9. `generateCheckedPrompt` (lib/image-prompt-rules.js) Not Visible — Possible Duplication
**File:** `routes/generation.js` (line 364) calls `generateCheckedPrompt` from `lib/image-prompt-rules.js`. Similar prompt validation logic exists in `generateWithClaimCheck` (lib/ability-claims.js).

**Impact:** Two similar but different validation pipelines for AI output.

**Fix:** Unify under single `validateAiOutput` utility with schema parameter.

---

### M10. `cors` Not Configured — Relies on Origin Check Only
**File:** `server.js` (no `cors` import)  
Origin check (lines 158–180) blocks cross-origin POST/PUT/DELETE/PATCH, but **GET requests from other origins succeed**. If auth is added later, this enables CSRF via GET.

**Impact:** Future auth + GET mutations = CSRF.

**Fix:** Install `cors` with strict origin whitelist; apply to all routes.

---

### M11. `DEBUG` / Test Endpoints Exposed in Production
**File:** `server.js` (lines 389–392)  
```javascript
if (process.env.AI_MOCK) {
  app.get('/api/__test/ai-prompts', ...)
  app.delete('/api/__test/ai-prompts', ...)
}
```
Only gated by `AI_MOCK`, not by `NODE_ENV !== 'production'`.

**Impact:** If `AI_MOCK` accidentally set in prod, test endpoints exposed.

**Fix:** Add `&& process.env.NODE_ENV !== 'production'` guard.

---

### M12. `runValidationBackground` Spawns PowerShell — Windows-Only
**File:** `server.js` (lines 427–440)  
```javascript
const ps = spawn('powershell.exe', ['-ExecutionPolicy', 'Bypass', ...])
```
Breaks on Linux/macOS (CI, containers).

**Impact:** Link validation doesn't run on non-Windows.

**Fix:** Rewrite `validate_links.ps1` in Node.js (portable) or use cross-platform shell.

---

### M13. `LINEAGE_MAP` Duplicate in `lib/db.js` and `routes/characters.js`
**Files:** `lib/db.js` (lines 147–150), `routes/characters.js` (lines 189–191)  
Slightly different keys (`vampires` vs `vampire` folder vs lineage).

**Impact:** Sync bugs when adding new lineages.

**Fix:** Single source of truth in `lib/db.js`; import everywhere.

---

### M14. `sheetLineage` Resolution Heuristic Fragile
**File:** `server.js` (lines 1124–1134)  
`_resolveSheetLineage` uses regex on free-text hints (`/mortal|смертн|гуль|ревенант/`). False positives possible (e.g., character named "Смертный" in vampire clan).

**Impact:** Wrong sheet template generated.

**Fix:** Use structured `lineageFolder` from card (already parsed) as primary; hint only as fallback.

---

### M15. `genTextWithRetry` Deadline Calculation Uses `timeScale` Multiplier on Total Deadline
**File:** `lib/ai/retry.js` (line 35)  
```javascript
const DEADLINE_MS = (local ? 20 * 60 * 1000 : 120 * 1000) * k;
```
For sheets (`SHEET_TIME_SCALE = 2`), deadline = 4 min (cloud) / 40 min (local). But each *attempt* also gets `attemptMs * k` (line 46). This means **total deadline scales, but per-attempt timeout also scales**, potentially allowing fewer retries.

**Impact:** Sheet generation (which needs more retries) gets fewer attempts due to scaled attempt timeout.

**Fix:** Scale total deadline only; keep per-attempt timeout fixed or scale differently.

---

### M16. `buildProseContext` Reads Files Sequentially in Loop
**File:** `routes/generation.js` (lines 57–78)  
```javascript
for (const rel of valid) {
  const txt = await fs.readFile(path.resolve(ROOT, rel), 'utf-8').catch(() => '');
  // ...
}
```
Sequential `await` in loop instead of `Promise.all`.

**Impact:** Unnecessary latency for multi-stub prose generation.

**Fix:** Use `Promise.all(valid.map(...))`.

---

### M17. `canon-check` Prompt Includes All Characters — Token Bloat
**File:** `routes/generation.js` (lines 1064–1074)  
Builds `facts` string with *every* character in city (up to 7000 chars). For large cities, this consumes significant context window.

**Impact:** Higher cost, slower response, potential truncation.

**Fix:** Filter to characters mentioned in the text being checked (extract names from `text` first).

---

### M18. Frontend: `scripts.js` Overrides `window.fetch` Globally
**File:** `public/scripts/scripts.js` (lines 4–13)  
```javascript
const _fetch = window.fetch.bind(window);
window.fetch = (url, opts) => { ... }
```
Breaks other libraries that expect native `fetch` behavior; makes debugging harder.

**Impact:** Hard to trace network issues; potential conflicts with future libs.

**Fix:** Use a wrapper function `apiFetch(url, opts)` instead of monkey-patching.

---

## 🟢 Low Issues

### L1. Inconsistent Error Response Format
Some routes return `{ ok: false, error: '...' }`, others `{ error: '...' }`, others throw for `serverError()` to catch. `sendError` (lib/ai/errors.js) standardizes but not all routes use it.

### L2. `console.log` / `console.warn` in Production Code
Many routes log at `info` level (e.g., `[generate-appearance] fallback model used`). No log level control.

### L3. Magic Numbers Throughout
- `20` (AI rate limit), `300000` (cleanup interval), `600` (rename attempts), `75000` (attempt ms), `15000` (cache TTL) — scattered as literals.

### L4. `aiBusy` Module (referenced server.js line 34) Not Reviewed
Global busy state for AI — potential race if multiple generations concurrent.

### L5. `wrapper.js` (entry point) Not Reviewed
Manages supervised restarts; critical for production stability.

### L6. `public/scripts/utils.js` Duplicates `CYRILLIC_TR` / `LATIN_TR` from `lib/parsers/shared.js`
Test at `all.test.js` line 291 checks parity — but duplication exists.

### L7. `THREAD_STATUS` / `threadStatusKey` Exported from Parsers but Defined in `lib/parsers/threads.js`
Circular dependency risk if threads imports parsers/index.

### L8. `mapLimit` Concurrency Helper (lib/db.js line 663) Not Used Consistently
Some loops use `Promise.all`, others `for...of` with await.

### L9. `SHEET_HEADER_FROM_CARD` / `_LINEAGE_SHEET_HEADER` Duplicate Field Lists
Lines 96–104 (chars.js) and 737–740 (db.js) — sync risk.

### L10. `package.json` — `selenium-webdriver` in `devDependencies` but `chromedriver.exe` Committed
Binary in repo (`web/tests/bin/chromedriver.exe`) — should be downloaded in CI.

---

## 🔵 Info / Suggestions

### I1. Consider TypeScript Migration
Large codebase with complex data shapes (character, location, sheet, generation contexts) would benefit from static typing. JSDoc types as interim step.

### I2. OpenAPI/Swagger Spec Missing
196 routes — no contract documentation. Hard for frontend/backend sync.

### I3. Structured Logging (JSON) Partially Implemented
`error-middleware.js` logs JSON, but `console.log` elsewhere is unstructured. Use Pino or similar.

### I4. Dependency Audit Needed
`undici` (8.10.0), `@anthropic-ai/sdk` (0.116.0), `@google/genai` (2.16.0) — check for CVEs and update policy.

---

## Prioritized Fix Plan

| Priority | Issues | Estimated Effort |
|----------|--------|------------------|
| **P0 (Do Now)** | C1, C2, C3, C4, H4, H5 | 1–2 days |
| **P1 (This Sprint)** | H1, H2, H3, H6, H7, H8, H9, H10 | 3–5 days |
| **P2 (Next Sprint)** | M1, M2, M3, M5, M6, M7, M10, M12, M13, M14 | 1–2 weeks |
| **P3 (Tech Debt)** | M4, M8, M9, M11, M15, M16, M17, M18, L1–L10 | Ongoing |

---

## Testing Gaps Identified

1. **No security tests** — path traversal, CSRF, XSS, auth bypass
2. **No load tests** — cache stampede, rate limiter, concurrent writes
3. **No integration tests for migrations** — only unit tests for migrate functions
4. **No tests for AI fallback chain** — mock provider doesn't exercise real provider errors
5. **Frontend tests only via Selenium** — no unit tests for `scripts.js`, `vampire-sheet.js`, etc.

---

## Files Most Needing Refactoring

1. `server.js` — split into modules
2. `routes/generation.js` — 1100+ lines, extract services
3. `routes/characters.js` — 780+ lines, extract sheet sync, import/export
4. `lib/db.js` — cache, parsing, filesystem mixed; split
5. `public/scripts/scripts.js` — 2000+ lines, modularize

---

*End of Report*