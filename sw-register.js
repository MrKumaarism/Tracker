/* ═══════════════════════════════════════════════════════
   Service worker registration + auto-update.

   Deliberately a plain script, not part of app.js: registration must not
   depend on the app module booting, and both pages need the same behaviour.

   The goal is that a push to GitHub shows up on next open with no reinstall
   and no manual cache clearing. Three things make that happen:
     1. updateViaCache:'none' — the browser must never serve service-worker.js
        from its HTTP cache, or an old worker can pin itself indefinitely.
     2. An explicit update() check on load and whenever the app is brought
        back to the foreground. An installed PWA can sit suspended for days.
     3. A one-shot reload when a new worker takes control, so the running page
        stops mixing old HTML with new assets.
   ═══════════════════════════════════════════════════════ */
(() => {
    // Lets the save finish and its message show before an update reloads.
    const AFTER_SAVE_MS = 2000;

    // If part of an update did not download, the app never starts and the page
    // shows 0 entries. Say that nothing is lost, and try again when it can work.
    window.addEventListener('error', (event) => {
        if (event.target?.type !== 'module' || document.getElementById('load-failed')) return;
        const notice = document.createElement('button');
        notice.id = 'load-failed';
        notice.type = 'button';
        notice.className = 'offline-badge is-visible';
        notice.style.cssText = 'white-space:normal;width:max-content;max-width:90vw';
        notice.textContent = 'App did not finish loading. Your entries are safe. Tap to retry';
        notice.addEventListener('click', () => window.location.reload());
        document.body.appendChild(notice);
        window.addEventListener('online', () => window.location.reload(), { once: true });
    }, true);

    if (!('serviceWorker' in navigator)) return;

    let reloading = false;

    // An update reloads the page, so it waits until nothing typed would be lost.
    let typing = false;
    let whenIdle = null;
    const runIfIdle = () => {
        if (typing || !whenIdle) return;
        const run = whenIdle;
        whenIdle = null;
        run();
    };
    const onceIdle = (run) => { whenIdle = run; runIfIdle(); };
    document.addEventListener('input', () => { typing = true; }, true);
    document.addEventListener('submit', () => {
        typing = false;
        setTimeout(runIfIdle, AFTER_SAVE_MS);
    }, true);

    // On a first-ever visit there is no controller yet, and clients.claim()
    // fires controllerchange straight away. Reloading then would just bounce
    // the page for no reason, so only react once a worker was already in
    // charge — that is the case that means "the code actually changed".
    const hadController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloading || !hadController) return;
        onceIdle(() => {
            reloading = true;
            window.location.reload();
        });
    });

    window.addEventListener('load', () => {
        navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' })
            .then((reg) => {
                reg.update().catch(() => {});

                const activate = () => {
                    // With no controller this is the first visit: nothing to replace.
                    if (reg.waiting && navigator.serviceWorker.controller) onceIdle(() => reg.waiting?.postMessage('skipWaiting'));
                };
                activate();
                reg.addEventListener('updatefound', () => {
                    reg.installing?.addEventListener('statechange', activate);
                });

                // iOS in particular freezes an installed PWA rather than
                // closing it, so "on load" alone can mean once a week.
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') reg.update().catch(() => {});
                });
            })
            .catch(() => {});
    });
})();
