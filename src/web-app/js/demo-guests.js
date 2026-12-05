/* Demo guests: the operator adds them in Operator setup under their real names, each with a demo ID card (QR).
   One store for both backends (BRIDGE.md, "Demo guests"):
   - Browser: js/dev-backend.js calls window.BellBotDemoGuests for the store, the rules and the demo IDs.
   - iPad: this file answers operator.demoGuests / addDemoGuest / removeDemoGuest / demoIDCard in the page, and
     hands a demo stay to the app with arrival.useDemoStay / arrival.acceptDemoID. The iPad's web view keeps no
     storage between launches, so the store is mirrored to the app with demo.load / demo.save.
   Demo IDs are signed with a fixed, public demo secret: they prove nothing outside the demo, but a typed or
   edited code does not pass. */
(() => {
  'use strict';
  const N = window.bellbotNative;
  const fail = (msg) => { throw new Error(msg); };
  const KEY = 'bellbot-dev.'; // the dev backend's keys, so a browser keeps the guests it already has
  const get = (k, d) => { try { const v = localStorage.getItem(KEY + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } };
  let persist = () => {};
  const set = (k, v) => { try { localStorage.setItem(KEY + k, JSON.stringify(v)); } catch (e) { /* private window */ } persist(); };

  const added = () => { const w = get('walkins', []); return Array.isArray(w) ? w : []; };

  /* The server keeps the directory (operator/guests.ts, in its durable store): POST /api/dev/guests {method, args} with
     operator.addDemoGuest / operator.demoGuests / operator.removeDemoGuest. Add guest, Operator setup, the enroll page
     and the voice check-in all read and write that one list; localStorage is only this page's cache of it. The iPad
     reaches the same server through the app (server.post) and falls back to its own store when there is none. */
  const onServer = !N || N.backend !== 'native';
  const adopt = (s) => {
    if (!s || s.ok === false || !Array.isArray(s.walkins)) return;
    try { localStorage.setItem(KEY + 'walkins', JSON.stringify(s.walkins)); localStorage.setItem(KEY + 'demoids', JSON.stringify(s.demoids || {})); } catch (e) { /* private window */ }
  };
  let chain = Promise.resolve();
  /** One directory call on the server; the answer's directory refreshes the cache. Throws the server's error. */
  function serverCall(method, args) {
    const run = async () => {
      const body = { method, args: args || {} };
      const s = onServer
        ? await fetch('/api/dev/guests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())
        : await N.call('server.post', { path: '/api/dev/guests', body });
      if (!s || s.ok === false) { const e = new Error((s && s.error) || 'The guest directory is unavailable.'); e.fromServer = !!s; throw e; }
      adopt(s);
      return s;
    };
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  }
  /** Reads the server's directory; guests this browser kept before the server did are handed to it once. */
  async function sync() {
    if (!onServer) return;
    const s = await serverCall('operator.demoGuests').catch(() => null);
    if (!s) return;
    if (!get('synced', false)) {
      const known = new Set(s.walkins.map((w) => w.reference));
      const mine = synced0.filter((w) => !known.has(w.reference));
      for (const w of mine) await serverCall('operator.importDemoGuest', { name: w.guestName, reference: w.reference, nights: w.nights, room: w.room, language: w.language }).catch(() => {});
      try { localStorage.setItem(KEY + 'synced', 'true'); } catch (e) { /* private window */ }
    }
  }
  const synced0 = onServer && !get('synced', false) ? added() : [];
  const ids = () => { const d = get('demoids', {}); return d && typeof d === 'object' ? d : {}; };
  const find = (ref) => added().find((w) => w.reference === String(ref || '').trim().toUpperCase()) || null;
  const isDemo = (r) => !!r && !!find(r.reference);

  const NAME_PART = /^[\p{L}][\p{L}\p{M} '’-]{0,39}$/u;
  const REF_RE = /^[A-Z0-9][A-Z0-9-]{0,15}$/; // any code from 1 character (letters A–Z, digits, hyphens), the same rule as the iPad
  /** Adds a demo guest. `taken(ref)` says whether another stay already uses a booking code. */
  function add({ name, givenName, surname, reference, nights, room, language }, taken) {
    const clean = (v) => String(v || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    const used = (ref) => !!find(ref) || taken(ref);
    // One name field is enough: "Zoë Keller" or just "Zoë".
    const full = clean(name), parts = full.split(' ');
    const given = full ? parts[0] : clean(givenName), family = full ? parts.slice(1).join(' ') : clean(surname);
    if (!NAME_PART.test(given) || (family && !NAME_PART.test(family))) fail('Enter a name using letters, spaces, hyphens or apostrophes.');
    let ref = clean(reference).toUpperCase();
    if (ref) {
      if (!REF_RE.test(ref)) fail('Use up to 16 letters A–Z, digits or hyphens for the booking code.');
      if (used(ref)) fail('That booking reference is already used.');
    } else {
      do { ref = 'ML-' + String(1000 + Math.floor(Math.random() * 9000)); } while (used(ref));
    }
    const n = Math.round(Number(nights) || 2);
    if (n < 1 || n > 28) fail('Choose 1 to 28 nights.');
    const roomName = clean(room) || 'Demo room';
    if (roomName.length > 40) fail('Keep the room name under 40 characters.');
    const digits = ref.replace(/\D/g, '');
    const stay = { reference: ref, guestName: family ? given + ' ' + family : given, documentEnding: (digits.slice(-4) || '0000').padStart(4, '0'), room: roomName, nights: n, nightlyRateCHF: 0,
      language: ['en', 'de', 'fr', 'it'].includes(language) ? language : 'en', demo: true };
    set('walkins', added().concat([stay]).slice(-50));
    return stay;
  }
  /** Removes a demo guest and voids their demo ID. Face enrollment is the backend's to forget. */
  function remove(reference) {
    const ref = String(reference || '').toUpperCase();
    if (!find(ref)) fail('Only added demo guests can be removed.');
    set('walkins', added().filter((w) => w.reference !== ref));
    const all = ids(); delete all[ref]; set('demoids', all);
    return ref;
  }
  function reset() { set('walkins', []); set('demoids', {}); }

  const DEMO_ISSUER = 'bellbot-demo-issuer-v1';
  const b64url = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = (str) => new TextDecoder().decode(Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
  async function sign(body) {
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(DEMO_ISSUER + '.' + body));
    return Array.from(new Uint8Array(h).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  async function issueID(stay) {
    const [givenName, ...rest] = stay.guestName.split(' ');
    const body = b64url(JSON.stringify({ r: stay.reference, g: givenName, s: rest.join(' '), e: stay.documentEnding, x: Date.now() + 7 * 24 * 3600e3 }));
    const token = 'BELLBOT-DEMOID.' + body + '.' + await sign(body);
    set('demoids', { ...ids(), [stay.reference]: token });
    if (onServer) serverCall('operator.saveDemoIDs', { ids: { [stay.reference]: token } }).catch(() => {});
    return token;
  }
  /** Checks a demo ID; `lookup(ref)` finds the stay it names. */
  async function readID(token, lookup) {
    const [tag, body, sig] = String(token || '').split('.');
    if (tag !== 'BELLBOT-DEMOID' || !body || sig !== await sign(body)) fail('This demo ID is not signed by the hotel’s demo issuer. Please call the hotel on +41 61 000 00 00.');
    let c;
    try { c = JSON.parse(unb64url(body)); } catch (e) { fail('This demo ID could not be read.'); }
    if (!(c.x > Date.now())) fail('This demo ID has expired. Please call the hotel on +41 61 000 00 00 for a new one.');
    const stay = lookup(c.r);
    if (!stay) fail('This demo ID belongs to a stay this hotel no longer has.');
    return { stay, signedID: { reference: stay.reference, passport: { givenName: c.g, surname: c.s, documentEnding: c.e }, expiresAt: c.x } };
  }
  /** The card shown in Operator setup; reissued when missing or expired. */
  async function card(reference, lookup) {
    const stay = lookup(reference);
    if (!stay || !isDemo(stay)) fail('Only demo guests have demo IDs.');
    let token = ids()[stay.reference];
    try { if (token) await readID(token, lookup); } catch (e) { token = null; }
    if (!token) token = await issueID(stay);
    return { token, guestName: stay.guestName, reference: stay.reference, expiresAt: JSON.parse(unb64url(token.split('.')[1])).x };
  }
  // Demo guests added before demo IDs existed have none: issue theirs now, as adding them does today.
  async function backfill() {
    const have = ids();
    for (const g of added()) if (!have[g.reference]) await issueID(g);
  }

  const synced = sync();
  window.BellBotDemoGuests = { added, ids, find, isDemo, add, remove, reset, issueID, readID, card, backfill, sync, serverCall, synced };

  /* ------------------------------------------------------------ iPad: the same section, answered in the page */
  if (!N || N.backend !== 'native') return;
  const nativeCall = N.call.bind(N);
  // The iPad's bundled stays (src/robot-sim/GuestDirectory.json) and its selfie demo stay: codes a demo guest cannot take.
  const BUNDLED = ['ML-2048', 'ML-3176', 'ML-9901'];
  const ready = nativeCall('demo.load').then((saved) => {
    const s = saved ? JSON.parse(saved) : null;
    if (s && Array.isArray(s.walkins)) {
      localStorage.setItem(KEY + 'walkins', JSON.stringify(s.walkins));
      localStorage.setItem(KEY + 'demoids', JSON.stringify(s.demoids || {}));
    }
  }).catch(() => {}).then(() => {
    persist = () => { nativeCall('demo.save', { state: JSON.stringify({ walkins: added(), demoids: ids() }) }).catch(() => {}); };
    // The native app learns every saved guest at launch, so its arrival camera knows them before any code is typed.
    for (const g of added()) nativeCall('demo.addGuest', asStay(g)).catch(() => {});
  });
  let arrivalRef = null; // the booking the app's check-in holds (arrival.state)
  N.on('arrival.state', (s) => { arrivalRef = s && s.reservation ? s.reservation.reference : null; });
  const asStay = (g) => ({ reference: g.reference, guestName: g.guestName, room: g.room, nights: g.nights });
  /** The server's directory into this iPad's store, and every guest in it to the app (demo.addGuest). No server: no change. */
  async function fromServer() {
    const before = new Set(added().map((g) => g.reference));
    const s = await serverCall('operator.demoGuests').catch(() => null);
    if (!s) return;
    persist();
    for (const g of added()) if (!before.has(g.reference)) nativeCall('demo.addGuest', asStay(g)).catch(() => {});
  }

  const handlers = {
    'operator.demoGuests': async () => {
      await fromServer();
      await backfill();
      return added().map((g) => ({ reference: g.reference, guestName: g.guestName, room: g.room, nights: g.nights, language: g.language || 'en', demo: true, enrolled: false }));
    },
    'operator.addDemoGuest': async (args) => {
      // The hotel server's directory first (the one the voice check-in reads); this iPad's own store only without a server.
      const s = await serverCall('operator.addDemoGuest', args || {}).catch((e) => (e.fromServer ? Promise.reject(e) : null));
      const stay = s && s.stay ? s.stay : add(args || {}, (ref) => BUNDLED.includes(ref));
      if (s) persist();
      await issueID(stay);
      if (s) serverCall('operator.saveDemoIDs', { ids: { [stay.reference]: ids()[stay.reference] } }).catch(() => {});
      await nativeCall('demo.addGuest', asStay(stay)); // the same guest, registered in the iPad app
      return { reference: stay.reference };
    },
    'operator.removeDemoGuest': async ({ reference }) => {
      const ref = String(reference || '').toUpperCase();
      if (!find(ref)) fail('Only added demo guests can be removed.');
      await nativeCall('arrival.forgetDemoStay', { reference: ref }); // face enrollment, attempts and ledger on the iPad
      await serverCall('operator.removeDemoGuest', { reference: ref }).catch(() => {});
      if (find(ref)) remove(ref);
      persist();
    },
    'operator.demoIDCard': ({ reference }) => card(reference, find),
    // Step 1: a demo guest's code goes to the app as the stay to check in.
    'arrival.lookup': async (args) => {
      if (!find(args && args.reference)) await fromServer();
      const g = find(args && args.reference);
      return g ? nativeCall('arrival.useDemoStay', asStay(g)) : nativeCall('arrival.lookup', args);
    },
    // Step 3 for a demo stay: the card this iPad issued for the booking, checked here. No camera reads it.
    // With camera: true the guest scans a (mock) ID card instead: OCR + Apertus check the name, the face matches its portrait.
    'arrival.scanID': async (args) => {
      const g = find(arrivalRef);
      if (!g || args.camera) return nativeCall('arrival.scanID', args);
      const token = ids()[g.reference];
      if (!token) fail('This demo guest has no demo ID yet. Please call the hotel on +41 61 000 00 00.');
      const { stay } = await readID(token, find);
      if (stay.reference !== g.reference) fail('This demo ID belongs to another booking. Change the booking or call the hotel on +41 61 000 00 00.');
      await nativeCall('arrival.acceptDemoID', { reference: stay.reference, guestName: stay.guestName });
      return { status: 'read' };
    },
  };
  N.call = async (method, args) => {
    const handle = handlers[method];
    if (!handle) return nativeCall(method, args);
    await ready;
    return handle(args || {});
  };
})();
