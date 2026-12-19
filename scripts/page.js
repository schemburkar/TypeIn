'use strict';

// Edge serializes this function to run in the tab's isolated world.
function fillSelectedField(requestId, text, sendKeys) {
    let field = document.activeElement;
    while (field) {
        const child = field.shadowRoot?.activeElement ??
            (field.localName === 'iframe' ? field.contentDocument?.activeElement : null);
        if (!child) {
            break;
        }
        field = child;
    }

    if (text !== undefined) {
        const target = globalThis.typeInTarget;
        if (target?.requestId !== requestId || !target.field.isConnected) {
            return 'The selected field is gone. Select it again and reopen Type In.';
        }
        field = target.field;
    }

    if (!field || field.matches(':disabled, [readonly]') ||
        !field.matches('input, textarea')) {
        return 'Select an editable text field on the page, then try again.';
    }

    const { selectionStart, selectionEnd, maxLength, value } = field;
    const hasSelection = typeof selectionStart === 'number';
    if (!hasSelection && !['email', 'number'].includes(field.type)) {
        return 'Select an editable text field on the page, then try again.';
    }

    if (text === undefined) {
        globalThis.typeInTarget = { requestId, field };
        return '';
    }

    const start = hasSelection ? selectionStart : 0;
    const end = hasSelection ? selectionEnd : value.length;
    if (maxLength >= 0 && value.length - (end - start) + text.length > maxLength) {
        return 'The text exceeds the selected field\'s length limit.';
    }

    const eventOptions = { bubbles: true, composed: true };
    if (sendKeys) {
        if (!hasSelection) {
            return 'Use Fill field for this type of input.';
        }

        for (const key of text) {
            if (!field.isConnected || field.matches(':disabled, [readonly]') ||
                typeof field.selectionStart !== 'number') {
                return 'Typing stopped because the selected field changed.';
            }
            const keyCode = /^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0;
            const keyOptions = { ...eventOptions, cancelable: true, key, keyCode };
            const inputOptions = { ...eventOptions, data: key, inputType: 'insertText' };
            const allowed = field.dispatchEvent(new KeyboardEvent('keydown', keyOptions)) &&
                field.dispatchEvent(new KeyboardEvent('keypress', {
                    ...keyOptions, keyCode: 0, charCode: key.codePointAt(0)
                })) &&
                field.dispatchEvent(new InputEvent('beforeinput', { ...inputOptions, cancelable: true }));
            const editable = field.isConnected && !field.matches(':disabled, [readonly]') &&
                typeof field.selectionStart === 'number';
            if (allowed && editable) {
                field.setRangeText(key, field.selectionStart, field.selectionEnd, 'end');
                field.dispatchEvent(new InputEvent('input', inputOptions));
            }
            field.dispatchEvent(new KeyboardEvent('keyup', keyOptions));
            if (!allowed) {
                return 'The page blocked a keystroke. Some text may already have been entered.';
            }
            if (!editable) {
                return 'Typing stopped because the selected field changed.';
            }
        }
        return '';
    }

    if (hasSelection) {
        field.setRangeText(text, start, end, 'end');
    } else {
        const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        set.call(field, text);
        if (!field.value) {
            set.call(field, value);
            return 'The text is invalid for the selected field.';
        }
    }
    field.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText'
    }));
    return '';
}

// Keep the payload in the isolated world until the user starts a drag.
function showDragHandle(text) {
    globalThis.removeTypeInDragHandle?.();
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;top:12px;right:12px;z-index:2147483647';
    const shadow = host.attachShadow({ mode: 'closed' });
    const tray = document.createElement('div');
    tray.style.cssText = 'display:flex;gap:8px;padding:8px;background:#1e2331;border-radius:8px;box-shadow:0 3px 12px #0005';

    const handle = document.createElement('button');
    handle.type = 'button';
    handle.textContent = 'Drag onto a field';
    handle.draggable = true;
    handle.style.cssText = 'cursor:grab;user-select:none;padding:8px';
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'Close';

    function remove() {
        clearTimeout(timer);
        text = '';
        host.remove();
        delete globalThis.removeTypeInDragHandle;
    }
    const timer = setTimeout(remove, 60_000);
    globalThis.removeTypeInDragHandle = remove;
    handle.addEventListener('dragstart', (event) => {
        event.dataTransfer.setData('text/plain', text);
        event.dataTransfer.effectAllowed = 'copy';
    });
    handle.addEventListener('dragend', (event) => {
        if (event.dataTransfer.dropEffect !== 'none') {
            remove();
        }
    });
    dismiss.addEventListener('click', remove);
    tray.append(handle, dismiss);
    shadow.append(tray);
    document.documentElement.append(host);
}

const textField = document.getElementById('typeIn-text');
const pasteButton = document.getElementById('paste');
const fillButton = document.getElementById('fill');
const keysButton = document.getElementById('send-keys');
const dragButton = document.getElementById('drag');
const status = document.getElementById('status');
let edited = false;
const requestId = crypto.randomUUID();
const target = (async () => {
    try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const [{ documentId, result }] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: fillSelectedField,
            args: [requestId]
        });
        return { tabId: tab.id, documentId, message: result };
    } catch {
        return { message: 'Type In cannot access this page.' };
    }
})();

textField.addEventListener('input', () => {
    edited = true;
    status.textContent = '';
});

function readClipboard() {
    // The extension's clipboardRead permission also allows the original paste command.
    // Try it while the popup is opening, before the async API checks window focus.
    const previousFocus = document.activeElement;
    const buffer = document.createElement('textarea');
    buffer.tabIndex = -1;
    buffer.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.append(buffer);
    try {
        buffer.focus({ preventScroll: true });
        document.execCommand('paste');
        if (buffer.value) {
            return buffer.value;
        }
    } catch {
        // Edge may disable the legacy command. Use the Clipboard API below.
    } finally {
        buffer.remove();
        previousFocus?.focus({ preventScroll: true });
    }
    return navigator.clipboard.readText();
}

async function pasteFromClipboard(explicit) {
    pasteButton.disabled = true;
    try {
        const text = await readClipboard();
        if (text && (explicit || !edited)) {
            textField.value = text;
            status.textContent = '';
            if (explicit || document.activeElement === textField) {
                textField.focus();
                textField.select();
            }
        } else if (!text && explicit) {
            status.textContent = 'The clipboard has no text.';
        }
    } catch {
        if (explicit) {
            status.textContent = 'Clipboard unavailable. Paste or type into the box.';
        }
    } finally {
        pasteButton.disabled = false;
    }
}

let clipboardRead = pasteFromClipboard(false);
window.addEventListener('focus', async () => {
    await clipboardRead;
    if (!edited && !textField.value) {
        clipboardRead = pasteFromClipboard(false);
    }
}, { once: true });
pasteButton.addEventListener('click', () => {
    clipboardRead = pasteFromClipboard(true);
});

dragButton.addEventListener('dragstart', (event) => {
    if (!textField.value || fillButton.disabled) {
        event.preventDefault();
        status.textContent = 'Paste or type text before dragging.';
        return;
    }
    event.dataTransfer.setData('text/plain', textField.value);
    event.dataTransfer.effectAllowed = 'copy';
});
dragButton.addEventListener('click', async () => {
    if (!textField.value) {
        await clipboardRead;
    }
    if (!textField.value) {
        status.textContent = 'Paste or type the text you want to drag.';
        textField.focus();
        return;
    }
    try {
        const { tabId, documentId } = await target;
        await chrome.scripting.executeScript({
            target: { tabId, documentIds: [documentId] },
            func: showDragHandle,
            args: [textField.value]
        });
        textField.value = '';
        window.close();
    } catch {
        status.textContent = 'Type In cannot open a drag handle on this page.';
    }
});

async function fill(sendKeys = false) {
    if (fillButton.disabled) {
        return;
    }
    fillButton.disabled = true;
    keysButton.disabled = true;
    if (!textField.value) {
        await clipboardRead;
    }
    if (!textField.value) {
        status.textContent = 'Paste or type the text you want to fill.';
        fillButton.disabled = false;
        keysButton.disabled = false;
        textField.focus();
        return;
    }
    status.textContent = '';
    try {
        const { tabId, documentId, message } = await target;
        if (message) {
            status.textContent = message;
            return;
        }
        const [{ result }] = await chrome.scripting.executeScript({
            target: { tabId, documentIds: [documentId] },
            func: fillSelectedField,
            args: [requestId, textField.value, sendKeys]
        });
        if (result) {
            status.textContent = result;
        } else {
            textField.value = '';
            window.close();
        }
    } catch {
        status.textContent = 'Type In cannot access this page.';
    } finally {
        fillButton.disabled = false;
        keysButton.disabled = false;
    }
}

fillButton.addEventListener('click', () => fill());
keysButton.addEventListener('click', () => fill(true));
textField.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        fill();
    }
});
