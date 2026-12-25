import browser from "webextension-polyfill";

export type ContentMessage =
    | { type: "getAutofillSuggestions" }
    | { type: "getAutofillCredentials"; itemId: string }
    | { type: "captureCredentials"; username: string; password: string; name?: string }
    | { type: "getPendingCapture" }
    | { type: "dismissPendingCapture" }
    | { type: "saveCapturedCredentials"; username: string; password: string; name: string; itemId?: string };

export type Message =
    | ContentMessage
    | { type: "loggedIn" }
    | { type: "loggedOut" }
    | { type: "locked" }
    | { type: "unlocked"; masterKey: string; accountId: string; handoffToken?: string }
    | { type: "startBiometricHandoff"; windowId: number }
    | { type: "focusBiometricHandoff" | "validateBiometricHandoff"; token: string }
    | { type: "abortBiometricHandoff"; token: string }
    | { type: "completeBiometricHandoff"; token: string; unlockId: string }
    | { type: "activity"; unlockId: string }
    | { type: "unlockStateCleared" }
    | { type: "requestMasterKey" }
    | { type: "fillActive"; value: string }
    | { type: "fillOnDrop"; value: string }
    | { type: "calcTOTP"; secret: string }
    | { type: "isContentReady" }
    | { type: "hasActiveInput" }
    | { type: "state-changed" };

export function isContentMessage(value: unknown): value is ContentMessage {
    if (!value || typeof value !== "object") {
        return false;
    }
    const msg = value as Record<string, unknown>;
    switch (msg.type) {
        case "getAutofillSuggestions":
        case "getPendingCapture":
        case "dismissPendingCapture":
            return true;
        case "getAutofillCredentials":
            return typeof msg.itemId === "string" && msg.itemId.length > 0;
        case "captureCredentials":
            return (
                typeof msg.username === "string" &&
                typeof msg.password === "string" &&
                msg.password.length > 0 &&
                (msg.name === undefined || typeof msg.name === "string")
            );
        case "saveCapturedCredentials":
            return (
                typeof msg.username === "string" &&
                typeof msg.password === "string" &&
                msg.password.length > 0 &&
                typeof msg.name === "string" &&
                (msg.itemId === undefined || typeof msg.itemId === "string")
            );
        default:
            return false;
    }
}

export function isMessage(value: unknown): value is Message {
    if (isContentMessage(value)) {
        return true;
    }
    if (!value || typeof value !== "object") {
        return false;
    }
    const msg = value as Record<string, unknown>;
    switch (msg.type) {
        case "unlocked":
            return (
                typeof msg.masterKey === "string" &&
                typeof msg.accountId === "string" &&
                (msg.handoffToken === undefined || typeof msg.handoffToken === "string")
            );
        case "startBiometricHandoff":
            return Number.isInteger(msg.windowId) && (msg.windowId as number) >= 0;
        case "focusBiometricHandoff":
        case "validateBiometricHandoff":
        case "abortBiometricHandoff":
            return typeof msg.token === "string";
        case "completeBiometricHandoff":
            return typeof msg.token === "string" && typeof msg.unlockId === "string";
        case "activity":
            return typeof msg.unlockId === "string";
        case "fillActive":
        case "fillOnDrop":
            return typeof msg.value === "string";
        case "calcTOTP":
            return typeof msg.secret === "string";
        default:
            return [
                "loggedIn",
                "loggedOut",
                "locked",
                "unlockStateCleared",
                "requestMasterKey",
                "isContentReady",
                "hasActiveInput",
                "state-changed",
            ].includes(msg.type as string);
    }
}

export interface AutofillSuggestion {
    id: string;
    name: string;
    username: string;
}

export interface AutofillSuggestionsResponse {
    loggedIn: boolean;
    locked: boolean;
    count: number;
    items: AutofillSuggestion[];
}

export interface AutofillCredentialsResponse {
    username: string;
    password: string;
}

export interface PendingCapturePrompt {
    action: "save" | "update";
    username: string;
    password: string;
    name: string;
    origin: string;
    itemId?: string;
    itemName?: string;
}

export interface UnlockResponse {
    id: string;
    masterKey?: string;
}

export async function messageTab(msg: Message) {
    const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (activeTab) {
        let contentReady = false;
        try {
            contentReady = await browser.tabs.sendMessage(activeTab.id!, { type: "isContentReady" });
        } catch (e) {}

        if (!contentReady) {
            await browser.scripting.executeScript({ target: { tabId: activeTab.id! }, files: ["content.js"] });
        }

        return browser.tabs.sendMessage(activeTab.id!, msg);
    } else {
        return Promise.resolve();
    }
}
