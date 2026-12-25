// ─────────────────────────────────────────────────────────────────────────────
// csv-import.ts — CSV parsing and browser password-export detection
//
// Pure functions only (no Obsidian or DOM APIs) so they can be unit-tested.
//
// Supported files:
//   Chrome / Brave / Edge   name,url,username,password[,note]
//   Firefox                 url,username,password,httpRealm,formSubmitURL,guid,…
//   Safari                  Title,URL,Username,Password,Notes,OTPAuth
//   Login Vault             title,username,password,url,notes,tags
//   Anything else           recognised by common column names (Bitwarden, 1Password, LastPass…)
// ─────────────────────────────────────────────────────────────────────────────

/** A login read from a CSV file, before it gets an id and timestamps. */
export interface ImportItem {
    title: string;
    username: string;
    password: string;
    url?: string;
    notes?: string;
    tags?: string[];
}

export interface CsvParseResult {
    /** Human-readable name of the detected file format. */
    format: string;
    items: ImportItem[];
    /** Data rows in the file (blank lines excluded). */
    totalRows: number;
    /** Rows that could not be used (no password, or nothing identifying the login). */
    skipped: number;
    /** Rows identical to an earlier row in the same file. */
    duplicatesInFile: number;
}

export class CsvImportError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CsvImportError";
    }
}

// ── Low-level CSV parsing (RFC 4180, forgiving) ─────────────────────────────

/** Picks the delimiter from the header line: comma, semicolon or tab (Excel in some locales uses ;). */
export function detectDelimiter(text: string): string {
    const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
    let inQuotes = false;
    for (const c of text) {
        if (c === '"') inQuotes = !inQuotes;
        else if (!inQuotes && (c === "\n" || c === "\r")) break;
        else if (!inQuotes && c in counts) counts[c]++;
    }
    let best = ",";
    for (const d of [";", "\t"]) if (counts[d] > counts[best]) best = d;
    return best;
}

/** Splits CSV text into rows of fields. Handles quoted fields, escaped quotes, embedded newlines and CRLF. */
export function parseCSV(text: string, delimiter = ","): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let inQuotes = false;
    const n = text.length;

    for (let i = 0; i < n; i++) {
        const c = text[i];
        if (inQuotes) {
            if (c === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                field += c;
            }
        } else if (c === '"' && field === "") {
            inQuotes = true;
        } else if (c === delimiter) {
            row.push(field);
            field = "";
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = "";
        } else {
            field += c;
        }
    }
    if (field !== "" || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    // Drop blank lines (a lone empty field).
    return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

// ── Columns ─────────────────────────────────────────────────────────────────

type Field = "title" | "url" | "username" | "password" | "notes" | "tags";

/** Lower-cased header names that map to each field, most specific first. */
const ALIASES: Record<Field, string[]> = {
    title: ["name", "title", "account", "account name", "item name", "site name"],
    url: ["url", "web site", "website", "login_uri", "login uri", "origin", "uri"],
    username: ["username", "user name", "login_username", "login", "user", "email", "login name"],
    password: ["password", "login_password", "pass"],
    notes: ["note", "notes", "extra", "comments", "comment"],
    tags: ["tags", "folder", "grouping", "group"],
};

function findColumns(headers: string[]): Partial<Record<Field, number>> {
    const lower = headers.map((h) => h.trim().toLowerCase());
    const cols: Partial<Record<Field, number>> = {};
    for (const field of Object.keys(ALIASES) as Field[]) {
        for (const alias of ALIASES[field]) {
            const idx = lower.indexOf(alias);
            if (idx !== -1) {
                cols[field] = idx;
                break;
            }
        }
    }
    return cols;
}

/** Names the export format from its header row. Informational only; columns are matched by name. */
export function detectFormat(headers: string[]): string {
    const h = new Set(headers.map((x) => x.trim().toLowerCase()));
    if (h.has("title") && h.has("username") && h.has("password") && h.has("url") && h.has("notes") && h.has("tags")) {
        return "Login Vault";
    }
    if (h.has("httprealm") || h.has("formsubmiturl") || h.has("guid")) return "Firefox";
    if (h.has("otpauth")) return "Safari";
    if (h.has("name") && h.has("url") && h.has("username") && h.has("password")) return "Chrome / Brave / Edge";
    return "Generic CSV";
}

// ── Mapping rows to logins ──────────────────────────────────────────────────

export function hostnameOf(url: string): string {
    try {
        return new URL(url).hostname.replace(/^www\./, "");
    } catch {
        return "";
    }
}

/**
 * Login Vault's own CSV export prefixes cells that start with = + - @ with an
 * apostrophe so spreadsheets don't run them as formulas. Undo that so a
 * password like "-abc" survives an export → import round trip.
 */
function undoFormulaGuard(value: string): string {
    return /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
}

/**
 * Identity of a login, used to skip duplicates: same site (host, or title when
 * there is no usable URL), same username, same password. A different password
 * for the same site and username is kept, so no data is ever dropped silently.
 */
export function dedupeKey(item: Pick<ImportItem, "title" | "username" | "password" | "url">): string {
    const site = (item.url ? hostnameOf(item.url) : "") || item.title.trim().toLowerCase();
    return [site, item.username.trim().toLowerCase(), item.password].join("\u0000");
}

/**
 * Parses a password-manager CSV export.
 * Throws CsvImportError if the file has no recognisable password column.
 */
export function parseLoginCsv(rawText: string): CsvParseResult {
    const text = rawText.replace(/^﻿/, ""); // Excel / some browsers write a BOM
    const rows = parseCSV(text, detectDelimiter(text));
    if (rows.length === 0) throw new CsvImportError("The file is empty.");

    const headers = rows[0];
    const cols = findColumns(headers);
    if (cols.password === undefined) {
        throw new CsvImportError(
            "No password column found. The first row should have headers such as name, url, username and password."
        );
    }
    if (cols.title === undefined && cols.url === undefined && cols.username === undefined) {
        throw new CsvImportError("The file has a password column but nothing to say which site or account it belongs to.");
    }

    const format = detectFormat(headers);
    const own = format === "Login Vault";
    const dataRows = rows.slice(1);

    const items: ImportItem[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    let duplicatesInFile = 0;

    for (const row of dataRows) {
        const cell = (field: Field): string => {
            const idx = cols[field];
            const v = idx === undefined ? "" : (row[idx] ?? "");
            return own ? undoFormulaGuard(v) : v;
        };

        const password = cell("password");
        const username = cell("username").trim();
        const url = cell("url").trim();
        let title = cell("title").trim();
        if (!title) title = hostnameOf(url) || url || username;

        if (!password || !title) {
            skipped++;
            continue;
        }

        const item: ImportItem = { title, username, password };
        if (url) item.url = url;
        const notes = cell("notes").trim();
        if (notes) item.notes = notes;
        const tagCell = cell("tags").trim();
        if (tagCell) {
            const tags = tagCell.split(own ? "|" : /[|;]/).map((t) => t.trim()).filter(Boolean);
            if (tags.length) item.tags = tags;
        }

        const key = dedupeKey(item);
        if (seen.has(key)) {
            duplicatesInFile++;
            continue;
        }
        seen.add(key);
        items.push(item);
    }

    return { format, items, totalRows: dataRows.length, skipped, duplicatesInFile };
}

/** Splits `items` into ones not yet in `existing` and a count of ones that already are. */
export function planImport(
    items: ImportItem[],
    existing: Pick<ImportItem, "title" | "username" | "password" | "url">[]
): { fresh: ImportItem[]; duplicates: number } {
    const have = new Set(existing.map(dedupeKey));
    const fresh: ImportItem[] = [];
    let duplicates = 0;
    for (const item of items) {
        const key = dedupeKey(item);
        if (have.has(key)) {
            duplicates++;
        } else {
            have.add(key);
            fresh.push(item);
        }
    }
    return { fresh, duplicates };
}

/** Adds `tag` to every item (no-op for an empty tag). */
export function withTag(items: ImportItem[], tag: string): ImportItem[] {
    const t = tag.trim();
    if (!t) return items;
    return items.map((i) => ({ ...i, tags: [...new Set([...(i.tags ?? []), t])] }));
}
