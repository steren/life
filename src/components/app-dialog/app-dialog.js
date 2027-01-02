let activeDialogPromise = Promise.resolve();

function ensureAppDialog(doc) {
    let dialog = doc.getElementById('app-dialog');
    if (dialog) return dialog;

    dialog = doc.createElement('dialog');
    dialog.id = 'app-dialog';
    dialog.className = 'app-dialog';
    dialog.setAttribute('aria-labelledby', 'app-dialog-title');
    dialog.setAttribute('aria-describedby', 'app-dialog-message');

    const body = doc.createElement('div');
    body.className = 'app-dialog-body';

    const titleEl = doc.createElement('h1');
    titleEl.id = 'app-dialog-title';
    titleEl.className = 'app-dialog-title';

    const msgEl = doc.createElement('p');
    msgEl.id = 'app-dialog-message';
    msgEl.className = 'app-dialog-message';

    const form = doc.createElement('form');
    form.method = 'dialog';
    form.className = 'app-dialog-actions';

    body.append(titleEl, msgEl, form);
    dialog.append(body);
    doc.body.append(dialog);
    return dialog;
}

function presentDialog({ mode, title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', okLabel = 'OK' }) {
    const run = async () => {
        const doc = globalThis.document;
        if (!doc || !doc.body) {
            return mode === 'confirm' ? false : undefined;
        }

        const dialog = ensureAppDialog(doc);
        if (typeof dialog.showModal !== 'function') {
            return mode === 'confirm' ? false : undefined;
        }

        const titleEl = dialog.querySelector('#app-dialog-title');
        const msgEl = dialog.querySelector('#app-dialog-message');
        const actionsEl = dialog.querySelector('.app-dialog-actions');

        titleEl.textContent = title || (mode === 'confirm' ? 'Confirm' : 'Notice');
        msgEl.textContent = message || '';
        actionsEl.replaceChildren();

        let initialFocusBtn;
        if (mode === 'confirm') {
            const cancelBtn = doc.createElement('button');
            cancelBtn.type = 'submit';
            cancelBtn.value = 'cancel';
            cancelBtn.className = 'secondary-btn';
            cancelBtn.autofocus = true;
            cancelBtn.textContent = cancelLabel;

            const confirmBtn = doc.createElement('button');
            confirmBtn.type = 'submit';
            confirmBtn.value = 'confirm';
            confirmBtn.className = 'primary-btn';
            confirmBtn.textContent = confirmLabel;

            actionsEl.append(cancelBtn, confirmBtn);
            initialFocusBtn = cancelBtn;
        } else {
            const okBtn = doc.createElement('button');
            okBtn.type = 'submit';
            okBtn.value = 'ok';
            okBtn.className = 'primary-btn';
            okBtn.autofocus = true;
            okBtn.textContent = okLabel;

            actionsEl.append(okBtn);
            initialFocusBtn = okBtn;
        }

        dialog.returnValue = '';
        const { promise, resolve } = Promise.withResolvers();

        dialog.addEventListener('close', () => {
            const outcome = dialog.returnValue;
            dialog.returnValue = '';
            resolve(mode === 'confirm' ? outcome === 'confirm' : undefined);
        }, { once: true });

        dialog.showModal();
        initialFocusBtn.focus();
        return promise;
    };

    const next = activeDialogPromise.then(run, run);
    activeDialogPromise = next.then(() => undefined, () => undefined);
    return next;
}

export function showAlertDialog({ title = 'Notice', message = '', okLabel = 'OK' } = {}) {
    return presentDialog({ mode: 'alert', title, message, okLabel });
}

export function showConfirmDialog({
    title = 'Confirm',
    message = '',
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel'
} = {}) {
    return presentDialog({ mode: 'confirm', title, message, confirmLabel, cancelLabel });
}
