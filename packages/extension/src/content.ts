import "@webcomponents/webcomponentsjs";
import browser from "webextension-polyfill";
import {
    AutofillCredentialsResponse,
    AutofillSuggestion,
    AutofillSuggestionsResponse,
    isMessage,
    Message,
    PendingCapturePrompt,
} from "./message";

const uiStyles = `
    :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }

    .pl-dropdown {
        position: fixed;
        z-index: 2147483647;
        min-width: 240px;
        max-width: 340px;
        background: #1b1e24;
        color: #f3f5f8;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
        overflow: hidden;
        font-size: 13px;
        line-height: 1.35;
    }

    .pl-dropdown-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 7px 11px;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: #8f9bb3;
        background: rgba(255, 255, 255, 0.03);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }

    .pl-dropdown-list {
        max-height: 220px;
        overflow-y: auto;
        margin: 0;
        padding: 4px;
        list-style: none;
    }

    .pl-dropdown-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 8px 10px;
        border-radius: 7px;
        cursor: pointer;
        user-select: none;
    }

    .pl-dropdown-item:hover,
    .pl-dropdown-item.active {
        background: rgba(59, 183, 249, 0.18);
    }

    .pl-item-name {
        font-weight: 600;
        color: #ffffff;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .pl-item-user {
        font-size: 12px;
        color: #a6b2c6;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .pl-locked-note {
        padding: 10px 12px;
        color: #cbd4e2;
        font-size: 12px;
    }

    .pl-banner {
        position: fixed;
        top: 16px;
        right: 16px;
        z-index: 2147483647;
        width: 320px;
        background: #1b1e24;
        color: #f3f5f8;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 12px;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.42);
        padding: 14px;
        font-size: 13px;
        line-height: 1.4;
    }

    .pl-banner-title {
        font-weight: 700;
        font-size: 14px;
        margin-bottom: 8px;
        display: flex;
        align-items: center;
        justify-content: space-between;
    }

    .pl-banner-close {
        background: transparent;
        border: none;
        color: #8f9bb3;
        font-size: 16px;
        cursor: pointer;
        padding: 2px 6px;
        border-radius: 6px;
    }

    .pl-banner-close:hover {
        color: #ffffff;
        background: rgba(255, 255, 255, 0.08);
    }

    .pl-banner-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        margin-bottom: 10px;
    }

    .pl-banner-label {
        font-size: 11px;
        color: #8f9bb3;
        text-transform: uppercase;
        letter-spacing: 0.04em;
    }

    .pl-banner-input {
        background: #111419;
        color: #ffffff;
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 7px;
        padding: 7px 9px;
        font-size: 13px;
        outline: none;
    }

    .pl-banner-input:focus {
        border-color: #3bb7f9;
    }

    .pl-banner-user {
        font-size: 12px;
        color: #cbd4e2;
        margin-bottom: 12px;
        word-break: break-all;
    }

    .pl-banner-actions {
        display: flex;
        gap: 8px;
        justify-content: flex-end;
    }

    .pl-btn {
        border: none;
        border-radius: 7px;
        padding: 7px 13px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
    }

    .pl-btn-secondary {
        background: rgba(255, 255, 255, 0.08);
        color: #d6deeb;
    }

    .pl-btn-secondary:hover {
        background: rgba(255, 255, 255, 0.14);
    }

    .pl-btn-primary {
        background: #3bb7f9;
        color: #0b111a;
    }

    .pl-btn-primary:hover {
        background: #5bc4fb;
    }

    .pl-btn-primary:disabled {
        opacity: 0.6;
        cursor: default;
    }
`;

class ExtensionContent {
    private _host: HTMLDivElement | null = null;
    private _shadow: ShadowRoot | null = null;
    private _dropdownEl: HTMLDivElement | null = null;
    private _bannerEl: HTMLDivElement | null = null;
    private _activeField: HTMLInputElement | null = null;
    private _suggestions: AutofillSuggestion[] = [];
    private _selectedIndex = 0;
    private _lastCapturedKey = "";

    async init() {
        if ((window as unknown as { __padlocContentInitialized?: boolean }).__padlocContentInitialized) {
            return;
        }
        (window as unknown as { __padlocContentInitialized?: boolean }).__padlocContentInitialized = true;

        browser.runtime.onMessage.addListener((msg: unknown) =>
            isMessage(msg) ? this._handleMessage(msg) : undefined
        );

        // Autofill listeners (focusin + click handles v-focus / autofocus inputs already focused on load)
        document.addEventListener("focusin", (e) => this._onFieldActivate(e.target), true);
        document.addEventListener("click", (e) => {
            if (e.target instanceof HTMLInputElement) {
                void this._onFieldActivate(e.target);
            }
        }, true);
        document.addEventListener("keydown", (e) => this._onKeyDown(e), true);
        document.addEventListener("mousedown", (e) => this._onMouseDown(e), true);
        window.addEventListener("scroll", () => this._repositionDropdown(), true);
        window.addEventListener("resize", () => this._repositionDropdown(), true);

        // Auto password capture listeners (native form submit + SPA submit clicks + 2-step email tracking)
        document.addEventListener("submit", (e) => this._onFormSubmit(e), true);
        document.addEventListener("click", (e) => this._onDocumentClick(e), true);
        document.addEventListener("change", (e) => this._onInputChange(e), true);

        // If the page auto-focused a login field (e.g. Vue v-focus / autofocus) before init(), show dropdown
        const active = this._getActiveInput();
        if (active && this._isLoginField(active)) {
            void this._onFieldActivate(active);
        }

        // Recover any pending credential capture from a pre-redirect login submit
        void this._checkPendingCapture();
    }

    private _ensureOverlayRoot(): ShadowRoot {
        if (this._shadow && this._host?.isConnected) {
            return this._shadow;
        }
        this._host = document.createElement("div");
        this._host.setAttribute("data-padloc-overlay", "true");
        this._shadow = this._host.attachShadow({ mode: "closed" });
        const style = document.createElement("style");
        style.textContent = uiStyles;
        this._shadow.appendChild(style);
        (document.body || document.documentElement).appendChild(this._host);
        return this._shadow;
    }

    private _handleMessage(msg: Message) {
        switch (msg.type) {
            case "fillActive":
                return Promise.resolve(this._fill(msg.value));
            case "hasActiveInput":
                return Promise.resolve(!!this._getActiveInput());
            case "isContentReady":
                return Promise.resolve(true);
        }
    }

    private _getActiveElement(doc: DocumentOrShadowRoot): Element | null {
        const el = doc.activeElement;
        return (el && el.shadowRoot && this._getActiveElement(el.shadowRoot)) || el;
    }

    private _isElementFillable(el: Element): el is HTMLInputElement {
        return (
            el instanceof HTMLInputElement &&
            !el.disabled &&
            !el.readOnly &&
            ["text", "number", "email", "password", "tel", "date", "month", "search", "url"].includes(el.type)
        );
    }

    private _isVisible(el: HTMLElement): boolean {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
    }

    private _isPasswordInput(el: HTMLInputElement): boolean {
        if (el.type === "password") return true;
        const ac = (el.autocomplete || "").toLowerCase();
        if (ac.includes("password")) return true;
        return el.type === "text" && /^(password|pass|passwd)$/i.test(el.name || el.id || "");
    }

    private _isUsernameCandidate(el: HTMLInputElement): boolean {
        if (el.type === "email") return true;
        if (!["text", "tel"].includes(el.type)) return false;
        const ac = (el.autocomplete || "").toLowerCase();
        if (ac.includes("username") || ac.includes("email")) return true;
        const labelText = el.labels
            ? Array.from(el.labels)
                  .map((l) => l.textContent || "")
                  .join(" ")
            : "";
        const hint = `${el.name} ${el.id} ${el.placeholder} ${el.getAttribute("aria-label") || ""} ${labelText}`.toLowerCase();
        return /(user|email|e-mail|login|account|identifier|phone)/.test(hint);
    }

    private _rememberIdentifier(value: string) {
        const trimmed = value.trim();
        if (!trimmed) return;
        try {
            sessionStorage.setItem("__padloc_last_identifier", JSON.stringify({ value: trimmed, ts: Date.now() }));
        } catch {
            // Ignore restricted storage
        }
    }

    private _getRememberedIdentifier(): string {
        try {
            const raw = sessionStorage.getItem("__padloc_last_identifier");
            if (!raw) return "";
            const parsed = JSON.parse(raw) as { value?: string; ts?: number };
            if (parsed.value && parsed.ts && Date.now() - parsed.ts < 5 * 60 * 1000) {
                return parsed.value;
            }
        } catch {
            // Ignore
        }
        return "";
    }

    private _onInputChange(e: Event) {
        const target = e.target;
        if (target instanceof HTMLInputElement && this._isUsernameCandidate(target) && target.value.trim()) {
            this._rememberIdentifier(target.value);
        }
    }

    private _findFormInputs(anchor: HTMLElement): { username: HTMLInputElement | null; password: HTMLInputElement | null } {
        const container = anchor.closest("form") || document.body;
        const inputs = Array.from(container.querySelectorAll("input")).filter(
            (el): el is HTMLInputElement => this._isElementFillable(el) && this._isVisible(el)
        );

        let password: HTMLInputElement | null = null;
        if (anchor instanceof HTMLInputElement && this._isPasswordInput(anchor)) {
            password = anchor;
        } else {
            password = inputs.find((el) => this._isPasswordInput(el)) || null;
        }

        let username: HTMLInputElement | null = null;
        if (anchor instanceof HTMLInputElement && !this._isPasswordInput(anchor)) {
            username = anchor;
        } else if (password) {
            const pwIndex = inputs.indexOf(password);
            const preceding = inputs.slice(0, pwIndex).reverse();
            username =
                preceding.find((el) => this._isUsernameCandidate(el)) ||
                preceding.find((el) => ["text", "email", "tel"].includes(el.type)) ||
                null;
        } else {
            username = inputs.find((el) => this._isUsernameCandidate(el)) || null;
        }

        return { username, password };
    }

    private _isLoginField(el: HTMLInputElement): boolean {
        if (this._isPasswordInput(el)) return true;
        if (this._isUsernameCandidate(el)) return true;
        const { password } = this._findFormInputs(el);
        return !!password && ["text", "email", "tel"].includes(el.type);
    }

    private _getActiveInput(): HTMLInputElement | null {
        const el = this._getActiveElement(document);
        return el && this._isElementFillable(el) ? el : null;
    }

    private _setNativeValue(input: HTMLInputElement, value: string) {
        const proto = Object.getPrototypeOf(input);
        const descriptor =
            Object.getOwnPropertyDescriptor(proto, "value") ||
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        if (descriptor?.set) {
            descriptor.set.call(input, value);
        } else {
            input.value = value;
        }
    }

    private async _fill(value: string, input: HTMLInputElement | null = this._getActiveInput()) {
        if (!input) {
            return false;
        }

        this._setNativeValue(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
    }

    private async _onFieldActivate(target: EventTarget | null) {
        if (!(target instanceof HTMLInputElement) || !this._isElementFillable(target) || !this._isLoginField(target)) {
            return;
        }
        if (this._dropdownEl && this._activeField === target) {
            return;
        }

        this._activeField = target;
        let res: AutofillSuggestionsResponse | null = null;
        try {
            res = (await browser.runtime.sendMessage({
                type: "getAutofillSuggestions",
            })) as AutofillSuggestionsResponse | null;
        } catch {
            return;
        }

        if (!res || this._activeField !== target) {
            return;
        }
        if (res.loggedIn && res.locked && res.count > 0) {
            this._renderLockedDropdown(target, res.count);
        } else if (!res.locked && res.items.length > 0) {
            this._suggestions = res.items;
            this._selectedIndex = 0;
            this._renderSuggestionsDropdown(target, res.items);
        } else {
            this._hideDropdown();
        }
    }

    private _renderLockedDropdown(target: HTMLInputElement, count: number) {
        const shadow = this._ensureOverlayRoot();
        this._hideDropdown();
        const dropdown = document.createElement("div");
        dropdown.className = "pl-dropdown";
        const header = document.createElement("div");
        header.className = "pl-dropdown-header";
        header.textContent = "Padloc Autofill";
        const note = document.createElement("div");
        note.className = "pl-locked-note";
        note.textContent = `${count} saved ${count === 1 ? "login" : "logins"} — unlock the extension (Cmd/Ctrl+Shift+P) to autofill.`;
        dropdown.append(header, note);
        shadow.appendChild(dropdown);
        this._dropdownEl = dropdown;
        this._positionDropdown(target, dropdown);
    }

    private _renderSuggestionsDropdown(target: HTMLInputElement, items: AutofillSuggestion[]) {
        const shadow = this._ensureOverlayRoot();
        this._hideDropdown();
        const dropdown = document.createElement("div");
        dropdown.className = "pl-dropdown";

        const header = document.createElement("div");
        header.className = "pl-dropdown-header";
        header.textContent = "Padloc Autofill";
        dropdown.appendChild(header);

        const list = document.createElement("ul");
        list.className = "pl-dropdown-list";

        items.forEach((item, index) => {
            const li = document.createElement("li");
            li.className = `pl-dropdown-item${index === this._selectedIndex ? " active" : ""}`;

            const nameEl = document.createElement("div");
            nameEl.className = "pl-item-name";
            nameEl.textContent = item.name;

            const userEl = document.createElement("div");
            userEl.className = "pl-item-user";
            userEl.textContent = item.username || "Fill password";

            li.append(nameEl, userEl);
            li.addEventListener("mousedown", (ev) => {
                ev.preventDefault();
                void this._applySuggestion(item.id);
            });
            list.appendChild(li);
        });

        dropdown.appendChild(list);
        shadow.appendChild(dropdown);
        this._dropdownEl = dropdown;
        this._positionDropdown(target, dropdown);
    }

    private _positionDropdown(target: HTMLInputElement, dropdown: HTMLDivElement) {
        const rect = target.getBoundingClientRect();
        const top = Math.min(rect.bottom + 4, window.innerHeight - 240);
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 260) - 8));
        dropdown.style.top = `${Math.max(8, top)}px`;
        dropdown.style.left = `${left}px`;
        dropdown.style.width = `${Math.max(rect.width, 250)}px`;
    }

    private _repositionDropdown() {
        if (this._dropdownEl && this._activeField && this._activeField.isConnected) {
            this._positionDropdown(this._activeField, this._dropdownEl);
        }
    }

    private _hideDropdown() {
        if (this._dropdownEl) {
            this._dropdownEl.remove();
            this._dropdownEl = null;
        }
        this._suggestions = [];
    }

    private async _applySuggestion(itemId: string) {
        const field = this._activeField;
        this._hideDropdown();
        if (!field) return;

        let creds: AutofillCredentialsResponse | null = null;
        try {
            creds = (await browser.runtime.sendMessage({
                type: "getAutofillCredentials",
                itemId,
            })) as AutofillCredentialsResponse | null;
        } catch {
            return;
        }
        if (!creds) return;

        const { username, password } = this._findFormInputs(field);
        if (username && creds.username) {
            await this._fill(creds.username, username);
        }
        if (password && creds.password) {
            await this._fill(creds.password, password);
        } else if (!username && creds.username && !this._isPasswordInput(field)) {
            await this._fill(creds.username, field);
        }
    }

    private _onMouseDown(e: MouseEvent) {
        if (this._host && e.composedPath().includes(this._host)) {
            return;
        }
        if (e.target !== this._activeField) {
            this._hideDropdown();
        }
    }

    private _onKeyDown(e: KeyboardEvent) {
        if (this._dropdownEl && this._suggestions.length > 0) {
            if (e.key === "ArrowDown") {
                e.preventDefault();
                this._selectedIndex = (this._selectedIndex + 1) % this._suggestions.length;
                if (this._activeField) this._renderSuggestionsDropdown(this._activeField, this._suggestions);
                return;
            }
            if (e.key === "ArrowUp") {
                e.preventDefault();
                this._selectedIndex = (this._selectedIndex - 1 + this._suggestions.length) % this._suggestions.length;
                if (this._activeField) this._renderSuggestionsDropdown(this._activeField, this._suggestions);
                return;
            }
            if (e.key === "Enter" && this._suggestions[this._selectedIndex]) {
                e.preventDefault();
                void this._applySuggestion(this._suggestions[this._selectedIndex].id);
                return;
            }
            if (e.key === "Escape") {
                this._hideDropdown();
                return;
            }
        }

        // Capture credentials on Enter inside a password input (SPA login forms)
        if (e.key === "Enter" && e.target instanceof HTMLInputElement && this._isPasswordInput(e.target)) {
            void this._attemptCapture(e.target);
        }
    }

    private _onFormSubmit(e: SubmitEvent) {
        if (e.target instanceof HTMLElement) {
            void this._attemptCapture(e.target);
        }
    }

    private _onDocumentClick(e: MouseEvent) {
        if (this._host && e.composedPath().includes(this._host)) {
            return;
        }
        const target = e.target instanceof HTMLElement ? e.target.closest("button, input[type='submit']") : null;
        if (target instanceof HTMLElement) {
            const { password } = this._findFormInputs(target);
            if (password && password.value) {
                void this._attemptCapture(target);
            }
        }
    }

    private async _attemptCapture(anchor: HTMLElement) {
        const { username, password } = this._findFormInputs(anchor);
        if (username && username.value.trim()) {
            this._rememberIdentifier(username.value);
        }
        if (!password || !password.value) {
            return;
        }
        const userVal = (username?.value || "").trim() || this._getRememberedIdentifier();
        const passVal = password.value;
        const captureKey = `${location.origin}|${userVal}|${passVal.length}`;
        if (captureKey === this._lastCapturedKey) {
            return;
        }
        this._lastCapturedKey = captureKey;

        try {
            const prompt = (await browser.runtime.sendMessage({
                type: "captureCredentials",
                username: userVal,
                password: passVal,
                name: document.title || location.hostname,
            })) as PendingCapturePrompt | null;
            if (prompt) {
                this._showCaptureBanner(prompt);
            }
        } catch {
            // Ignore if background is unavailable
        }
    }

    private async _checkPendingCapture() {
        try {
            const prompt = (await browser.runtime.sendMessage({
                type: "getPendingCapture",
            })) as PendingCapturePrompt | null;
            if (prompt) {
                this._showCaptureBanner(prompt);
            }
        } catch {
            // Ignore
        }
    }

    private _hideBanner() {
        if (this._bannerEl) {
            this._bannerEl.remove();
            this._bannerEl = null;
        }
    }

    private _showCaptureBanner(prompt: PendingCapturePrompt) {
        const shadow = this._ensureOverlayRoot();
        this._hideBanner();

        const banner = document.createElement("div");
        banner.className = "pl-banner";

        const titleRow = document.createElement("div");
        titleRow.className = "pl-banner-title";
        const titleText = document.createElement("span");
        titleText.textContent = prompt.action === "update" ? "Update password in Padloc?" : "Save password to Padloc?";
        const closeBtn = document.createElement("button");
        closeBtn.className = "pl-banner-close";
        closeBtn.textContent = "×";
        closeBtn.addEventListener("click", () => {
            this._hideBanner();
            void browser.runtime.sendMessage({ type: "dismissPendingCapture" }).catch(() => {});
        });
        titleRow.append(titleText, closeBtn);

        const fieldWrap = document.createElement("div");
        fieldWrap.className = "pl-banner-field";
        const label = document.createElement("label");
        label.className = "pl-banner-label";
        label.textContent = "Item Name";
        const nameInput = document.createElement("input");
        nameInput.className = "pl-banner-input";
        nameInput.type = "text";
        nameInput.value = prompt.name;
        fieldWrap.append(label, nameInput);

        const userRow = document.createElement("div");
        userRow.className = "pl-banner-user";
        userRow.textContent = prompt.username ? `Account: ${prompt.username}` : `Site: ${prompt.origin}`;

        const actions = document.createElement("div");
        actions.className = "pl-banner-actions";

        const dismissBtn = document.createElement("button");
        dismissBtn.className = "pl-btn pl-btn-secondary";
        dismissBtn.textContent = "Not now";
        dismissBtn.addEventListener("click", () => {
            this._hideBanner();
            void browser.runtime.sendMessage({ type: "dismissPendingCapture" }).catch(() => {});
        });

        const saveBtn = document.createElement("button");
        saveBtn.className = "pl-btn pl-btn-primary";
        saveBtn.textContent = prompt.action === "update" ? "Update" : "Save";
        saveBtn.addEventListener("click", async () => {
            saveBtn.disabled = true;
            saveBtn.textContent = "Saving...";
            try {
                await browser.runtime.sendMessage({
                    type: "saveCapturedCredentials",
                    username: prompt.username,
                    password: prompt.password,
                    name: nameInput.value.trim() || prompt.name,
                    itemId: prompt.itemId,
                });
            } finally {
                this._hideBanner();
            }
        });

        actions.append(dismissBtn, saveBtn);
        banner.append(titleRow, fieldWrap, userRow, actions);
        shadow.appendChild(banner);
        this._bannerEl = banner;
    }
}

new ExtensionContent().init();
