/* Standalone guest tablet. The iPad handles check-in through its native bridge. */
function createGuestTablet(onLeave) {
  const dialog = document.getElementById('tablet');
  const content = document.getElementById('tablet-content');
  const specimens = [
    { name: 'Alex Morgan', ending: '2048' },
    { name: 'Noa Keller', ending: '7316' },
    { name: 'Sam River', ending: '2048' },
  ];
  let visit = 0, directory, booking;

  function page(title, markup) {
    content.innerHTML = '<h1 id="tablet-heading" tabindex="-1"></h1>' + markup;
    const heading = content.querySelector('h1');
    heading.textContent = title;
    dialog.scrollTop = 0;
    heading.focus({ preventScroll: true });
  }

  function bookingEntry() {
    booking = null;
    page('Welcome to the hotel', `
      <form><label for="booking-reference">Booking reference</label>
      <input id="booking-reference" autocomplete="off" autocapitalize="characters" required>
      <p class="note"></p><p class="error" role="alert"></p>
      <button class="primary">Find my booking</button></form>`);
    content.querySelector('.note').textContent = 'Demo bookings: ' + directory.map(row => row.reference).join(' · ');
    content.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const reference = content.querySelector('input').value.trim().toUpperCase();
      booking = directory.find(row => row.reference === reference);
      if (booking) chooseSpecimen();
      else content.querySelector('.error').textContent = 'Booking not found. Try a listed demo reference.';
    };
  }

  function chooseSpecimen() {
    page('Choose your specimen', `
      <p class="note">Pick a fictional hotel card for a local demo comparison.</p>
      <form><label for="specimen-card">Specimen card</label><select id="specimen-card"></select>
      <button class="primary">Compare with booking</button></form>`);
    const select = content.querySelector('select');
    specimens.forEach((card, index) => select.add(new Option(card.name + ' · ending ' + card.ending, index)));
    content.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const card = specimens[Number(select.value)];
      if (card.name.toLowerCase() !== booking.guestName.toLowerCase() || card.ending !== booking.documentEnding) {
        page('No matching stay', `
          <p>The selected specimen and booking have different guest details.</p>
          <button class="primary" id="retry-card">Choose another specimen</button>
          <button class="secondary" id="retry-booking">Change booking</button>`);
        content.querySelector('#retry-card').onclick = chooseSpecimen;
        content.querySelector('#retry-booking').onclick = bookingEntry;
        return;
      }
      page('Review your stay', `
        <p class="note">The specimen name and document ending match the booking.</p>
        <p class="details"></p><button class="primary">Confirm check-in</button>`);
      content.querySelector('.details').textContent = booking.guestName + ' · ' + booking.reference + '\n' +
        booking.room + ' · ' + booking.nights + (booking.nights === 1 ? ' night' : ' nights');
      content.querySelector('button').onclick = () => {
        page('Check-in complete', '<p></p><button class="primary">Return to lobby</button>');
        content.querySelector('p').textContent = 'Welcome, ' + booking.guestName + '. Your demo check-in is complete.';
        content.querySelector('button').onclick = () => dialog.close();
      };
    };
  }

  async function open() {
    const request = ++visit;
    dialog.showModal();
    page('Opening guest services', '<p>Loading the hotel directory…</p>');
    try {
      const response = await fetch('./GuestDirectory.json');
      if (!response.ok) throw Error('Directory unavailable');
      const rows = await response.json();
      if (request !== visit || !dialog.open) return;
      directory = rows;
      bookingEntry();
    } catch {
      if (request !== visit || !dialog.open) return;
      page('Directory unavailable', '<p>Open the lobby through the local hotel web server to load the demo bookings.</p><button class="primary">Try again</button>');
      content.querySelector('button').onclick = open;
    }
  }
  document.getElementById('leave-tablet').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    ++visit;
    booking = directory = null;
    content.replaceChildren();
    onLeave();
  });
  return { open };
}
