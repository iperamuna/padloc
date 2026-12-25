import { BiometricHandoff } from "./biometric-handoff";
import browser, { Menus, Runtime } from "webextension-polyfill";
import { setPlatform } from "@padloc/core/src/platform";
import { App } from "@padloc/core/src/app";
import { Field, FieldType, VaultItem } from "@padloc/core/src/item";
import { base64ToBytes } from "@padloc/core/src/encoding";
import { uuid } from "@padloc/core/src/util";
import { BackgroundPlatform } from "./background-platform";
import { FetchSender } from "./fetch";
import {
    AutofillCredentialsResponse,
    AutofillSuggestionsResponse,
    ContentMessage,
    isContentMessage,
    isMessage,
    Message,
    messageTab,
    PendingCapturePrompt,
} from "./message";
import { autoLockAlarm, isValidUnlockState, lockDeadline, UnlockStateStore, UnlockState } from "./unlock-state";
import { ExtensionSessionStorage } from "./storage";

setPlatform(new BackgroundPlatform());

class ExtensionBackground {
    app = new App(new FetchSender(process.env.PL_SERVER_URL!));
    private _unlockStateStore = new UnlockStateStore(new ExtensionSessionStorage(), browser.alarms);
    private _biometricHandoff = new BiometricHandoff(browser, uuid);
    private _queue: Promise<unknown> = Promise.resolve();
    private _ready: Promise<void>;
    private _pendingCaptures = new Map<number, { prompt: PendingCapturePrompt; expiresAt: number }>();

    constructor() {
        // Register listeners synchronously on every worker start. Every handler
        // waits for initialization and runs serially to avoid lock/unlock races.
        browser.runtime.onMessage.addListener((msg: unknown, sender: Runtime.MessageSender) => {
            if (!isMessage(msg) || sender.id !== browser.runtime.id) {
                return;
            }
            const isPopupSender = sender.url?.split(/[?#]/)[0] === browser.runtime.getURL("popup.html");
            if (!isPopupSender) {
                // Content scripts may only invoke strictly scoped, origin-verified
                // autofill and credential capture messages from top-level frames.
                if (
                    isContentMessage(msg) &&
                    sender.tab?.id !== undefined &&
                    typeof sender.tab.url === "string" &&
                    (sender.frameId === undefined || sender.frameId === 0)
                ) {
                    const tabId = sender.tab.id;
                    const tabUrl = sender.tab.url;
                    return this._run(() => this._handleContentMessage(msg, tabId, tabUrl));
                }
                return;
            }
            // popup.html is also a trusted extension page when opened in a
            // browser tab. Content scripts have the host page's sender URL,
            // so the exact extension URL check still excludes them.
            if (msg.type === "completeBiometricHandoff" || msg.type === "abortBiometricHandoff") {
                // Do not hold the serialized state queue while openPopup loads
                // a UI that immediately requests its unlock key from that queue.
                return this._run(async () => {
                    if (msg.type === "abortBiometricHandoff") {
                        const pending = await this._biometricHandoff.abort(msg.token, sender.tab?.id);
                        if (pending && pending.accountId === this.app.account?.id) await this._lock();
                        return pending;
                    }
                    const unlock = await this._restoreUnlockState();
                    if (!unlock || unlock.unlockId !== msg.unlockId) return false;
                    return this._biometricHandoff.complete(msg.token, sender.tab?.id, this.app.account?.id);
                }).then((pending) => (pending ? this._biometricHandoff.reopen(pending) : false));
            }
            return this._run(() => this._handleMessage(msg, sender));
        });
        browser.tabs.onUpdated.addListener(() => this._refresh());
        browser.tabs.onActivated.addListener(() => this._refresh());
        browser.tabs.onRemoved.addListener((tabId) => {
            this._pendingCaptures.delete(tabId);
        });
        browser.contextMenus.onClicked.addListener((info: Menus.OnClickData) => {
            this._run(async () => {
                await this._restoreUnlockState();
                await this._contextMenuClicked(info.menuItemId as string);
            }).catch(() => this._reportError());
        });
        browser.alarms.onAlarm.addListener((alarm) => {
            if (alarm.name === autoLockAlarm) {
                this._refresh();
            }
        });
        this._ready = this._initialize();
        this._refresh();
    }

    private async _initialize() {
        // Chrome supports explicitly restricting access; Firefox's session area
        // is already restricted and does not expose setAccessLevel.
        const sessionStorage = browser.storage.session as typeof browser.storage.session & {
            setAccessLevel?: (options: { accessLevel: string }) => Promise<void>;
        };
        await sessionStorage.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
        await this.app.load(false);
    }

    private _run<T>(fn: () => Promise<T>): Promise<T> {
        const result = this._queue.then(async () => {
            await this._ready;
            return fn();
        });
        this._queue = result.catch(() => {});
        return result;
    }

    private _reportError() {
        // Do not log messages or unlock state data, which can contain secrets.
        console.error("Padloc background operation failed.");
    }

    private _refresh() {
        this._run(async () => {
            await this._restoreUnlockState();
            await this._update();
        }).catch(() => this._reportError());
    }

    private async _restoreUnlockState(): Promise<UnlockState | null> {
        const unlockState = await this._unlockStateStore.read();
        if (!unlockState) {
            if (!this.app.state.locked) {
                await this._lock();
            }
            return null;
        }
        if (!isValidUnlockState(unlockState, this.app.account?.id)) {
            await this._lock();
            return null;
        }
        try {
            if (this.app.state.locked) {
                // The popup already synchronizes. Restoring a worker must not
                // start a second sync that could race a lock or a popup save.
                await this.app.unlockWithMasterKey(base64ToBytes(unlockState.masterKey), false);
            }
            // Crypto/storage operations can outlast the deadline too.
            if (!isValidUnlockState(unlockState, this.app.account?.id)) {
                await this._lock();
                return null;
            }
        } catch (e) {
            await this._lock();
            return null;
        }
        await this._unlockStateStore.schedule(unlockState);
        return unlockState;
    }

    private async _lock() {
        this._pendingCaptures.clear();
        await this._biometricHandoff.cancel();
        await this._unlockStateStore.clear();
        await this.app.lock();
        await browser.runtime.sendMessage({ type: "unlockStateCleared" }).catch(() => {});
        await this._update();
    }

    private async _touch(unlockState: UnlockState) {
        // An awaited browser API can resume after sleep, past the old deadline.
        if (!isValidUnlockState(unlockState, this.app.account?.id)) {
            await this._lock();
            return null;
        }
        unlockState.lastActivity = Date.now();
        unlockState.expiresAt = lockDeadline(this.app.settings, unlockState.lastActivity);
        if (!isValidUnlockState(unlockState, this.app.account?.id)) {
            await this._lock();
            return null;
        }
        await this._unlockStateStore.write(unlockState);
        if (!isValidUnlockState(unlockState, this.app.account?.id)) {
            await this._lock();
            return null;
        }
        return unlockState;
    }

    private async _handleMessage(msg: Message, sender: Runtime.MessageSender) {
        switch (msg.type) {
            case "startBiometricHandoff":
                if (process.env.PL_EXTENSION_BROWSER !== "firefox" || sender.tab) return false;
                await this.app.load(false);
                if (!this.app.account || !this.app.remembersMasterKey) return false;
                return this._biometricHandoff.start(msg.windowId, this.app.account.id);
            case "focusBiometricHandoff":
                return this._biometricHandoff.focus(msg.token, sender.tab?.id, this.app.account?.id);
            case "validateBiometricHandoff":
                return this._biometricHandoff.valid(msg.token, sender.tab?.id, this.app.account?.id);
            case "locked":
            case "loggedOut":
                await this._lock();
                await this.app.load(false);
                break;
            case "unlocked": {
                if (
                    msg.handoffToken !== undefined &&
                    !(await this._biometricHandoff.valid(msg.handoffToken, sender.tab?.id, this.app.account?.id))
                )
                    return null;
                // The popup saves its encrypted snapshot before sending this.
                await this.app.load(false);
                if (!this.app.account || this.app.account.id !== msg.accountId) {
                    return null;
                }
                await this.app.unlockWithMasterKey(base64ToBytes(msg.masterKey), false);
                const unlockState = new UnlockState({
                    unlockId: await uuid(),
                    accountId: msg.accountId,
                    masterKey: msg.masterKey,
                    lastActivity: Date.now(),
                    expiresAt: null,
                });
                if (!(await this._touch(unlockState))) {
                    return null;
                }
                await this._update();
                return { id: unlockState.unlockId };
            }
            case "requestMasterKey": {
                const unlockState = await this._restoreUnlockState();
                if (!unlockState) {
                    return null;
                }
                if (!(await this._touch(unlockState))) {
                    return null;
                }
                return { id: unlockState.unlockId, masterKey: unlockState.masterKey };
            }
            case "activity": {
                const unlockState = await this._restoreUnlockState();
                // A delayed popup message cannot revive an expired/older unlock state.
                if (!unlockState || unlockState.unlockId !== msg.unlockId) {
                    return false;
                }
                return !!(await this._touch(unlockState));
            }
            case "state-changed": {
                await this.app.load(false);
                const unlockState = await this._restoreUnlockState();
                if (unlockState) {
                    unlockState.expiresAt = lockDeadline(this.app.settings, unlockState.lastActivity);
                    if (!isValidUnlockState(unlockState, this.app.account?.id)) {
                        await this._lock();
                    } else {
                        await this._unlockStateStore.write(unlockState);
                    }
                }
                break;
            }
            default:
                return;
        }
        await this._update();
    }

    private _extractIdentifier(item: VaultItem): string {
        const direct = item.fields.find(
            (f) => (f.type === FieldType.Email || f.type === FieldType.Username) && f.value
        );
        if (direct?.value) return direct.value;
        const byName = item.fields.find(
            (f) =>
                f.type === FieldType.Text &&
                f.value &&
                /(email|e-mail|user|login|account)/i.test(f.name || "")
        );
        return byName?.value || "";
    }

    private _extractFieldValue(item: VaultItem, types: FieldType[]): string {
        const field = item.fields.find((f) => types.includes(f.type) && f.value);
        return field?.value || "";
    }

    private _parseOrigin(url: string): { origin: string; hostname: string } | null {
        try {
            const parsed = new URL(url);
            if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
                return null;
            }
            return { origin: parsed.origin, hostname: parsed.hostname };
        } catch {
            return null;
        }
    }

    private _getMatchingItems(tabUrl: string, hostname: string) {
        const direct = this.app.getItemsForUrl(tabUrl);
        if (direct.length > 0) {
            return direct;
        }
        // Fallback: match items where a URL or text field contains the exact hostname
        // (e.g. saved without https:// or imported as a text field).
        const lowerHost = hostname.toLowerCase();
        const found: { item: VaultItem; vault: unknown }[] = [];
        for (const vault of this.app.vaults) {
            for (const item of vault.items) {
                const hasHost = item.fields.some((f) => {
                    if (!f.value || (f.type !== FieldType.Url && f.type !== FieldType.Text)) return false;
                    const val = f.value.trim().toLowerCase();
                    if (val === lowerHost) return true;
                    try {
                        const withScheme = val.includes("://") ? val : `https://${val}`;
                        return new URL(withScheme).hostname.toLowerCase() === lowerHost;
                    } catch {
                        return false;
                    }
                });
                if (hasHost) {
                    found.push({ item, vault });
                }
            }
        }
        return found;
    }

    private async _handleContentMessage(
        msg: ContentMessage,
        tabId: number,
        tabUrl: string
    ): Promise<unknown> {
        const originInfo = this._parseOrigin(tabUrl);
        if (!originInfo) {
            return null;
        }
        await this._restoreUnlockState();

        switch (msg.type) {
            case "getAutofillSuggestions": {
                const count = await this.app.state.index.matchUrl(tabUrl);
                if (!this.app.state.loggedIn) {
                    return { loggedIn: false, locked: true, count: 0, items: [] } as AutofillSuggestionsResponse;
                }
                if (this.app.state.locked) {
                    return { loggedIn: true, locked: true, count, items: [] } as AutofillSuggestionsResponse;
                }
                const matches = this._getMatchingItems(tabUrl, originInfo.hostname);
                const items = matches.map(({ item }) => ({
                    id: item.id,
                    name: item.name || originInfo.hostname,
                    username: this._extractIdentifier(item),
                }));
                return { loggedIn: true, locked: false, count: items.length, items } as AutofillSuggestionsResponse;
            }
            case "getAutofillCredentials": {
                if (this.app.state.locked || !this.app.state.loggedIn) {
                    return null;
                }
                // Verify the requested item actually matches the sender tab's URL.
                const match = this._getMatchingItems(tabUrl, originInfo.hostname).find(
                    ({ item }) => item.id === msg.itemId
                );
                if (!match) {
                    return null;
                }
                const username = this._extractIdentifier(match.item);
                const password = this._extractFieldValue(match.item, [FieldType.Password]);
                return { username, password } as AutofillCredentialsResponse;
            }
            case "captureCredentials": {
                if (this.app.state.locked || !this.app.state.loggedIn || !this.app.mainVault) {
                    return null;
                }
                const username = msg.username.trim();
                const password = msg.password;
                if (!password) {
                    return null;
                }
                const matches = this._getMatchingItems(tabUrl, originInfo.hostname);
                // If an existing login already has the exact same username & password, skip prompting.
                for (const { item } of matches) {
                    const existingUser = this._extractIdentifier(item);
                    const existingPass = this._extractFieldValue(item, [FieldType.Password]);
                    if (existingPass === password && (!username || existingUser.toLowerCase() === username.toLowerCase())) {
                        this._pendingCaptures.delete(tabId);
                        return null;
                    }
                }
                // Check if we should offer an update to an existing matching account.
                const existingMatch =
                    matches.find(({ item }) => {
                        const existingUser = this._extractIdentifier(item);
                        return username && existingUser.toLowerCase() === username.toLowerCase();
                    }) || (matches.length === 1 && !username ? matches[0] : undefined);

                const prompt: PendingCapturePrompt = existingMatch
                    ? {
                          action: "update",
                          username: username || this._extractIdentifier(existingMatch.item),
                          password,
                          name: existingMatch.item.name || originInfo.hostname,
                          origin: originInfo.origin,
                          itemId: existingMatch.item.id,
                          itemName: existingMatch.item.name || originInfo.hostname,
                      }
                    : {
                          action: "save",
                          username,
                          password,
                          name: (msg.name || "").trim() || originInfo.hostname,
                          origin: originInfo.origin,
                      };

                this._pendingCaptures.set(tabId, { prompt, expiresAt: Date.now() + 60_000 });
                return prompt;
            }
            case "getPendingCapture": {
                const entry = this._pendingCaptures.get(tabId);
                if (!entry) {
                    return null;
                }
                if (Date.now() > entry.expiresAt || this.app.state.locked || !this.app.state.loggedIn) {
                    this._pendingCaptures.delete(tabId);
                    return null;
                }
                // Only show on the same hostname (survives login -> dashboard redirect).
                const pendingOrigin = this._parseOrigin(entry.prompt.origin);
                if (!pendingOrigin || pendingOrigin.hostname !== originInfo.hostname) {
                    return null;
                }
                return entry.prompt;
            }
            case "dismissPendingCapture": {
                this._pendingCaptures.delete(tabId);
                return true;
            }
            case "saveCapturedCredentials": {
                this._pendingCaptures.delete(tabId);
                if (this.app.state.locked || !this.app.state.loggedIn || !this.app.mainVault) {
                    return { ok: false, error: "Vault is locked." };
                }
                const username = msg.username.trim();
                const password = msg.password;
                const name = msg.name.trim() || originInfo.hostname;

                if (msg.itemId) {
                    const found = this.app.getItem(msg.itemId);
                    if (!found) {
                        return { ok: false, error: "Item not found." };
                    }
                    const fields = found.item.fields.map((f) => new Field(f));
                    const passField = fields.find((f) => f.type === FieldType.Password);
                    if (passField) {
                        passField.value = password;
                    } else {
                        fields.push(new Field({ name: "Password", value: password, type: FieldType.Password }));
                    }
                    if (username) {
                        const userField = fields.find((f) => f.type === FieldType.Username || f.type === FieldType.Email);
                        if (userField) {
                            userField.value = username;
                        } else {
                            fields.unshift(
                                new Field({
                                    name: username.includes("@") ? "Email" : "Username",
                                    value: username,
                                    type: username.includes("@") ? FieldType.Email : FieldType.Username,
                                })
                            );
                        }
                    }
                    await this.app.updateItem(found.item, { name, fields }, true, true);
                } else {
                    const fields: Field[] = [];
                    if (username) {
                        fields.push(
                            new Field({
                                name: username.includes("@") ? "Email" : "Username",
                                value: username,
                                type: username.includes("@") ? FieldType.Email : FieldType.Username,
                            })
                        );
                    }
                    fields.push(new Field({ name: "Password", value: password, type: FieldType.Password }));
                    fields.push(new Field({ name: "URL", value: originInfo.origin, type: FieldType.Url }));
                    await this.app.createItem({
                        name,
                        vault: this.app.mainVault,
                        fields,
                    });
                }
                await this._update();
                await browser.runtime.sendMessage({ type: "state-changed" }).catch(() => {});
                return { ok: true };
            }
        }
    }

    private async _getActiveTab() {
        const [tab] = await browser.tabs.query({ currentWindow: true, active: true });
        return tab || null;
    }

    private async _contextMenuClicked(menuItemId: string) {
        if (menuItemId === "openPopup") {
            await browser.action.openPopup?.();
            return;
        }
        if (this.app.state.locked) {
            return;
        }
        const match = menuItemId.match(/^item\/([^\/]+)\/(\d+)$/);
        if (!match) {
            return;
        }
        const [, id, ind] = match;
        const item = this.app.getItem(id);
        const field = item?.item.fields[parseInt(ind, 10)];
        if (!field) {
            return;
        }
        const value = await field.transform();
        // TOTP calculation can be asynchronous: check expiry again before fill.
        if (await this._restoreUnlockState()) {
            await messageTab({ type: "fillActive", value });
        }
    }

    private async _getCountForTab() {
        const tab = await this._getActiveTab();
        return tab?.url ? this.app.state.index.matchUrl(tab.url) : 0;
    }

    private async _update() {
        const count = await this._getCountForTab();
        await browser.action.setBadgeText({ text: count && this.app.settings.extensionBadge ? count.toString() : "" });
        // Safari controls the badge color; tolerate hosts without the color API.
        await browser.action.setBadgeBackgroundColor?.({ color: "#ff6666" });
        await browser.action.setIcon({ path: this.app.account ? "icon.png" : "icon-grayscale.png" });
        await browser.action.setTitle({ title: this.app.account ? process.env.PL_APP_NAME || "" : "Please Log In" });
        await browser.contextMenus.removeAll();
        if (!count || !this.app.state.loggedIn) {
            return;
        }
        if (this.app.state.locked) {
            const canOpenPopup = typeof browser.action.openPopup === "function";
            await browser.contextMenus.create({
                id: "openPopup",
                title: `${count > 1 ? `${count} items` : "1 item"} found${canOpenPopup ? "" : " (unlock to view)"}`,
                enabled: canOpenPopup,
                contexts: ["editable"],
            });
        } else {
            const tab = await this._getActiveTab();
            const items = tab?.url ? this.app.getItemsForUrl(tab.url) : [];
            for (const { item } of items) {
                await browser.contextMenus.create({ id: `item/${item.id}`, title: item.name, contexts: ["editable"] });
                for (const [index, field] of item.fields.entries()) {
                    await browser.contextMenus.create({
                        parentId: `item/${item.id}`,
                        id: `item/${item.id}/${index}`,
                        title: field.name,
                        contexts: ["editable"],
                    });
                }
            }
        }
    }
}

new ExtensionBackground();
