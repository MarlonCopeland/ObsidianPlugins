// ─────────────────────────────────────────────────────────────────────────────
// ImportCsvModal.ts — Import logins from a CSV (browser password export)
// ─────────────────────────────────────────────────────────────────────────────

import { App, Notice } from "obsidian";
import type LoginVaultPlugin from "../main";
import { CsvImportError, CsvParseResult, parseLoginCsv, planImport, withTag } from "../csv-import";
import { SecretModal } from "./components";

const DEFAULT_TAG = "imported";

/**
 * Two steps: choose a file, then review what was found and confirm.
 * It is a SecretModal so it closes (and drops the parsed passwords) when the
 * vault locks.
 */
export class ImportCsvModal extends SecretModal {
    private plugin: LoginVaultPlugin;
    private parsed: CsvParseResult | null = null;
    private fileName = "";
    private tag = DEFAULT_TAG;
    private busy = false;

    constructor(app: App, plugin: LoginVaultPlugin) {
        super(app);
        this.plugin = plugin;
        this.modalEl.addClass("lv-import-modal");
    }

    onOpen(): void {
        this.titleEl.setText("Import passwords from CSV");
        this.renderPick();
    }

    onClose(): void {
        this.parsed = null; // don't keep imported passwords in memory
        this.contentEl.empty();
    }

    // ── Step 1: choose a file ─────────────────────────────────────────────────

    private renderPick(error?: string): void {
        const { contentEl } = this;
        contentEl.empty();

        contentEl.createEl("p", {
            text: "Import saved logins from Chrome, Brave, Edge, Firefox or Safari, or any CSV with name, url, username and password columns.",
            cls: "lv-import-lead",
        });

        const steps = contentEl.createEl("ol", { cls: "lv-import-steps" });
        [
            "In your browser, open its password manager settings and choose Export passwords (Chrome, Brave and Edge: Settings → Passwords).",
            "Save the .csv file, then choose it below.",
        ].forEach((s) => steps.createEl("li", { text: s }));

        contentEl.createDiv({
            cls: "lv-import-warning",
            text: "The exported file contains your passwords in plain text. Delete it as soon as the import is done (and empty the recycle bin).",
        });

        if (error) contentEl.createDiv({ cls: "lv-import-error", text: error, attr: { role: "alert" } });

        const picker = contentEl.createEl("input", {
            type: "file",
            attr: { accept: ".csv,text/csv", "aria-label": "CSV file" },
            cls: "lv-import-file",
        });
        picker.addEventListener("change", async () => {
            const file = picker.files?.[0];
            if (!file) return;
            try {
                this.parsed = parseLoginCsv(await file.text());
                this.fileName = file.name;
                this.renderReview();
            } catch (e) {
                const msg = e instanceof CsvImportError ? e.message : "Couldn't read that file: " + (e as Error).message;
                this.renderPick(msg);
            }
        });

        const row = contentEl.createDiv("lv-btn-row");
        row.createEl("button", { text: "Cancel", cls: "lv-btn-ghost" }).onclick = () => this.close();
    }

    // ── Step 2: review and confirm ────────────────────────────────────────────

    private renderReview(): void {
        const parsed = this.parsed;
        if (!parsed) return this.renderPick();
        const { contentEl } = this;
        contentEl.empty();

        const existing = this.plugin.store.getAllCredentials();
        const { fresh, duplicates } = planImport(parsed.items, existing);

        const summary = contentEl.createDiv("lv-import-summary");
        const line = (label: string, value: string) => {
            const r = summary.createDiv("lv-import-row");
            r.createSpan({ text: label, cls: "lv-import-label" });
            r.createSpan({ text: value, cls: "lv-import-value" });
        };
        line("File", this.fileName);
        line("Detected format", parsed.format);
        line("Ready to import", String(fresh.length));
        if (duplicates > 0) line("Already in your vault (skipped)", String(duplicates));
        if (parsed.duplicatesInFile > 0) line("Repeated in the file (skipped)", String(parsed.duplicatesInFile));
        if (parsed.skipped > 0) line("Unusable rows, e.g. no password (skipped)", String(parsed.skipped));

        if (fresh.length > 0) {
            const sample = fresh.slice(0, 5).map((i) => i.title);
            const more = fresh.length > sample.length ? `, and ${fresh.length - sample.length} more` : "";
            contentEl.createEl("p", { text: `Includes: ${sample.join(", ")}${more}.`, cls: "lv-import-sample" });

            contentEl.createEl("label", { text: "Tag for imported entries (optional)", cls: "lv-field-label" });
            const tagInput = contentEl.createEl("input", {
                type: "text",
                value: this.tag,
                placeholder: "e.g. chrome",
                cls: "lv-text-input",
                attr: { autocomplete: "off", spellcheck: "false" },
            });
            tagInput.addEventListener("input", () => { this.tag = tagInput.value; });
        } else {
            contentEl.createEl("p", { text: "There is nothing new to import from this file.", cls: "lv-import-sample" });
        }

        const row = contentEl.createDiv("lv-btn-row");
        const back = row.createEl("button", { text: "Choose another file", cls: "lv-btn-ghost" });
        const go = row.createEl("button", {
            text: fresh.length > 0 ? `Import ${fresh.length} ${fresh.length === 1 ? "login" : "logins"}` : "Close",
            cls: "lv-btn-primary",
        });
        back.onclick = () => { if (!this.busy) { this.parsed = null; this.renderPick(); } };
        go.onclick = async () => {
            if (fresh.length === 0) { this.close(); return; }
            await this.runImport(go, back);
        };
    }

    private async runImport(go: HTMLButtonElement, back: HTMLButtonElement): Promise<void> {
        const parsed = this.parsed;
        const key = this.plugin.auth.getSessionKey();
        if (!parsed || !key) { new Notice("Vault must be unlocked"); this.close(); return; }
        if (this.busy) return;

        this.busy = true;
        go.disabled = true;
        back.disabled = true;
        go.setText("Importing…");
        try {
            const result = await this.plugin.store.importLogins(withTag(parsed.items, this.tag), key);
            this.plugin.refreshOpenViews();
            const dup = result.duplicates > 0 ? `, ${result.duplicates} already there` : "";
            new Notice(`Imported ${result.added} ${result.added === 1 ? "login" : "logins"}${dup}. Now delete the CSV file.`, 8000);
            this.close();
        } catch (e) {
            new Notice("Import failed: " + (e as Error).message);
            this.busy = false;
            go.disabled = false;
            back.disabled = false;
            go.setText("Try again");
        }
    }
}
