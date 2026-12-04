/* window.bellbotNative: one promise-based API for the web UI, two backends.
   - iPad: the app's WKScriptMessageHandlerWithReply named "bellbotNative" (Sources/Concierge/Hybrid).
     Native events arrive through window.__bellbotNativeEvent(name, payload).
   - Browser: js/dev-backend.js registers itself with window.bellbotNative.useDevBackend(impl).
   See README.md for the method and event table. */
(() => {
  'use strict';
  const listeners = new Map();
  const nativeHandler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bellbotNative;
  let dev = null;

  function emit(name, payload) {
    for (const fn of listeners.get(name) || []) {
      try { fn(payload); } catch (e) { console.error('[bellbotNative]', name, e); }
    }
    for (const fn of listeners.get('*') || []) {
      try { fn(name, payload); } catch (e) { console.error('[bellbotNative]', e); }
    }
  }

  // Native calls this with a name and a JSON-compatible payload (never templates script source).
  window.__bellbotNativeEvent = (name, payload) => emit(String(name), payload);

  window.bellbotNative = {
    /** 'native' inside the iPad app, 'dev' in a browser. */
    get backend() { return nativeHandler ? 'native' : 'dev'; },
    /** Calls a method. Resolves with its result or rejects with an Error carrying the user-facing message. */
    async call(method, args) {
      if (nativeHandler) {
        const reply = await nativeHandler.postMessage({ method, args: args || {} });
        if (reply && reply.ok === false) throw new Error(reply.error || 'The iPad could not finish this step.');
        return reply ? reply.result : undefined;
      }
      if (!dev) throw new Error('No backend: load js/dev-backend.js in a browser.');
      return dev.call(method, args || {});
    },
    /** Subscribes to an event ('*' receives all). Returns an unsubscribe function. */
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name).delete(fn);
    },
    useDevBackend(impl) { if (!nativeHandler) { dev = impl; impl.attach(emit); } },
  };
})();
