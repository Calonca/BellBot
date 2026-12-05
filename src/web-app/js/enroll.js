/* enroll.html: the operator's guest list, with no model, microphone, camera or 3D scene.
   One code path for guests: operator.demoGuests / addDemoGuest / removeDemoGuest / demoIDCard, the same bridge methods
   the live page's Add guest and Operator setup call (server directory in a browser, the app on the iPad). */
(() => {
  'use strict';
  const N = window.bellbotNative;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const call = (m, a) => N.call(m, a || {});
  let busy = false;

  async function load() {
    let guests;
    try { guests = await call('operator.demoGuests'); }
    catch (e) { $('guestList').innerHTML = '<p class="empty">Could not read the guest list: ' + esc(e.message) + '</p>'; return; }
    guests = (guests || []).slice().sort((a, b) => Number(!!a.demo) - Number(!!b.demo) || String(a.guestName).localeCompare(b.guestName));
    if (!guests.length) { $('guestList').innerHTML = '<p class="empty">No guests yet.</p>'; return; }
    $('guestList').innerHTML = '<table><thead><tr><th>Name</th><th>Code</th><th class="nights">Nights</th><th class="face">Face</th><th></th></tr></thead><tbody>'
      + guests.map((g) => '<tr data-ref="' + esc(g.reference) + '"><td>' + esc(g.guestName) + (g.demo ? '' : ' <span class="pill">sample</span>') + '</td>'
        + '<td class="code">' + esc(g.reference) + '</td><td class="nights">' + esc(g.nights) + '</td>'
        + '<td class="face"><span class="pill' + (g.enrolled ? ' yes' : '') + '">' + (g.enrolled ? 'enrolled' : 'not yet') + '</span></td>'
        + '<td class="act">' + (g.demo ? '<button class="ghost" data-act="show">Show</button> <button class="danger" data-act="remove">Remove</button>' : '') + '</td></tr>').join('')
      + '</tbody></table>';
  }

  async function show(reference, fresh) {
    const box = $('issued');
    let c;
    try { c = await call('operator.demoIDCard', { reference }); } catch (e) { c = null; }
    const name = c ? c.guestName : '';
    box.innerHTML = '<p class="who">' + esc(name) + (fresh ? ' is checked in for the demo' : '') + '</p>'
      + '<p class="code" id="issuedCode">' + esc(reference) + '</p>'
      + '<p class="say">Tell them: “Your code is ' + esc(reference) + ', or just say your name.”</p>'
      + (c && window.BellBotQR ? '<div class="qr" title="Demo ID card: show it at the ID step">' + window.BellBotQR.svg(c.token, 168) + '<p class="say">Demo ID card (not an identity document)</p></div>' : '');
    box.hidden = false;
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  $('addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const name = $('enrollName').value.trim();
    if (!name) { $('enrollMsg').textContent = 'Enter a name.'; return; }
    busy = true; $('enrollAdd').disabled = true; $('enrollMsg').textContent = '';
    try {
      const r = await call('operator.addDemoGuest', { name, reference: $('enrollRef').value.trim(), nights: Number($('enrollNights').value) || 2 });
      $('enrollName').value = ''; $('enrollRef').value = '';
      await load();
      await show(r.reference, true);
    } catch (err) { $('enrollMsg').textContent = err.message || String(err); }
    finally { busy = false; $('enrollAdd').disabled = false; }
  });

  $('guestList').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || busy) return;
    const ref = b.closest('tr').dataset.ref;
    if (b.dataset.act === 'show') return show(ref, false);
    if (b.dataset.act === 'remove') {
      if (!confirm('Remove ' + ref + '?')) return;
      busy = true;
      try { await call('operator.removeDemoGuest', { reference: ref }); if ($('issuedCode')?.textContent === ref) $('issued').hidden = true; }
      catch (err) { $('enrollMsg').textContent = err.message || String(err); }
      finally { busy = false; }
      load();
    }
  });
  $('enrollRefresh').addEventListener('click', load);
  // Another tab or phone may add someone: keep the list current.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  setInterval(() => { if (!document.hidden && !busy) load(); }, 15000);
  load();
})();
