/* The offline city guide, copied from Sources/HotelCore/BaselWalkingGuide.swift (same data and search).
   Coordinates are percentages in the north-up schematic of central Basel. Keep both in sync. */
(() => {
  'use strict';
  const P = (x, y) => ({ x, y });
  const hotel = P(40, 32), station = P(53, 91), bridge = P(51, 16), schifflaende = P(43, 21);
  const barfuesserplatz = P(49, 54), cathedral = P(59, 41), museum = P(67, 56), gate = P(10, 32);
  const stop = (name, category, icon, aliases, meters, path, directions) =>
    ({ name, category, icon, aliases, meters, path, directions, id: name, minutes: Math.ceil(meters / 75) });

  const stops = [
    stop('Basel SBB', 'Railway station', 'tram-front',
      ['sbb', 'central station', 'main station', 'train station', 'hauptbahnhof', 'railway stations'], 1500,
      [hotel, P(42, 42), barfuesserplatz, P(55, 63), P(50, 80), station],
      ['Walk south along Gerbergasse to Barfüsserplatz and continue uphill past the Elisabethenkirche.', 'Follow Elisabethenstrasse to the station area and enter Basel SBB at Centralbahnplatz.']),
    stop('Kunstmuseum Basel', 'Art museum', 'landmark',
      ['kunstmuseum', 'museum of fine arts', 'art gallery', 'art galleries', 'museum', 'museums'], 850,
      [hotel, P(42, 42), barfuesserplatz, P(54, 50), museum],
      ['Follow Gerbergasse south to Barfüsserplatz, then take Streitgasse to Freie Strasse.', 'Continue uphill to Bankverein and turn left onto St. Alban-Graben. The Hauptbau is at number 16.']),
    stop('Confiserie Schiesser', 'Café', 'coffee',
      ['schiesser', 'coffee', 'coffee shops', 'cafes', 'bakery'], 70,
      [hotel, P(37, 30)], ['Walk across Marktplatz to number 19, opposite the red town hall.']),
    stop('Confiserie Bachmann', 'Café', 'coffee',
      ['bachmann', 'coffee', 'coffee shops', 'cafes', 'bakery'], 300,
      [hotel, schifflaende, P(39, 20)], ['Follow Eisengasse north toward the Rhine and Schifflände.', 'Turn left along the river to Blumenrain 1.']),
    stop('Coop Vitality Apotheke Am Marktplatz', 'Pharmacy', 'briefcase-medical',
      ['pharmacies', 'chemist', 'drugstore', 'apotheke'], 100,
      [hotel, P(36, 35)], ['Leave Marktplatz on Hutgasse. The pharmacy is at number 15.']),
    stop('Basler Münster', 'Cathedral', 'landmark',
      ['basel minster', 'basel cathedral', 'basel munster', 'church', 'churches'], 550,
      [hotel, P(46, 41), P(53, 44), cathedral],
      ['Take Freie Strasse to Münsterberg and climb the hill.', 'Continue along Rittergasse to the cathedral on Münsterplatz.']),
    stop('Pfalz', 'Viewpoint', 'binoculars',
      ['views', 'viewpoints', 'viewing terrace', 'rhine overlook'], 600,
      [hotel, P(46, 41), P(53, 44), cathedral, P(62, 39)],
      ['Follow Freie Strasse and climb Münsterberg. Continue along Rittergasse to Münsterplatz.', 'Walk around the cathedral to the Pfalz terrace overlooking the Rhine.']),
    stop('Mittlere Brücke', 'Bridge', 'waves',
      ['middle bridge', 'rhine', 'waterfront', 'river'], 350,
      [hotel, schifflaende, bridge],
      ['Follow Eisengasse from Marktplatz to Schifflände.', 'Walk out onto Mittlere Brücke for a view along the Rhine.']),
    stop('Restaurant Löwenzorn', 'Swiss restaurant', 'utensils',
      ['restaurants', 'dinner', 'lunch', 'swiss food', 'loewenzorn'], 300,
      [hotel, P(35, 36), P(30, 38), P(28, 40)],
      ['Take Hutgasse and continue uphill along Spalenberg.', 'Turn onto Gemsberg for Restaurant Löwenzorn at number 2.']),
    stop('University Botanical Garden', 'Garden', 'tree-deciduous',
      ['botanical gardens', 'botanischer garten', 'park', 'parks', 'gardens'], 750,
      [hotel, P(35, 36), P(27, 37), P(20, 36), gate, P(12, 26)],
      ['Climb Hutgasse and Spalenberg, then follow Spalenvorstadt to Spalentor.', 'Turn north beside the gate to the garden entrance at Spalengraben 8.']),
    stop('Spalentor', 'City gate', 'landmark',
      ['spalen gate', 'old city gate', 'city gates'], 650,
      [hotel, P(35, 36), P(27, 37), P(20, 36), gate],
      ['Follow Hutgasse and climb Spalenberg through the Old Town.', 'Cross Petersgraben and continue along Spalenvorstadt to the medieval gate.']),
  ].sort((a, b) => a.meters - b.meters);

  function words(value) {
    return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
  }

  function results(query) {
    const term = words(query || '');
    if (['', 'basel', 'central basel', 'old town', 'places', 'nearby places'].includes(term)) return stops;
    const padded = ' ' + term + ' ';
    return stops.filter((s) => [s.name, s.category, ...s.aliases].some((entry) => {
      const label = ' ' + words(entry) + ' ';
      return label.includes(padded) || padded.includes(label);
    }));
  }

  // Geographic waypoints for the pedestrian entrances. Street addresses use swisstopo's address directory.
  const coordinates = {
    'Basel SBB': [47.54746, 7.58970],
    'Kunstmuseum Basel': [47.554317, 7.594012],
    'Confiserie Schiesser': [47.558075, 7.587469],
    'Confiserie Bachmann': [47.560047, 7.587576],
    'Coop Vitality Apotheke Am Marktplatz': [47.557564, 7.587447],
    'Basler Münster': [47.556282, 7.591960],
    'Pfalz': [47.55664, 7.59291],
    'Mittlere Brücke': [47.56098, 7.58969],
    'Restaurant Löwenzorn': [47.556767, 7.586221],
    'University Botanical Garden': [47.558216, 7.581721],
    'Spalentor': [47.55823, 7.58108],
  };
  for (const s of stops) {
    const [lat, lng] = coordinates[s.name];
    s.location = { lat, lng };
  }

  /* Web-only card details for the touch screen (not in the Swift guide): a tile style, sample opening hours,
     price level (0 free … 3 upscale) and rating, and one line about the place. Shown on screen as sample details. */
  const D = (kind, hours, price, rating, blurb) => ({ kind, hours, price, rating, blurb });
  const details = {
    'Basel SBB': D('transit', null, null, null, 'Basel’s main railway station, with trains across Switzerland and over the border to France and Germany.'),
    'Kunstmuseum Basel': D('culture', [600, 1080], 2, 4.7, 'One of the oldest public art collections in the world, from Holbein to Picasso.'),
    'Confiserie Schiesser': D('food', [480, 1110], 2, 4.5, 'A tea room above the market square. Try a slice of cake and Basler Läckerli.'),
    'Confiserie Bachmann': D('food', [450, 1110], 1, 4.4, 'Pastries, chocolate and coffee by the Rhine, a short walk from Schifflände.'),
    'Coop Vitality Apotheke Am Marktplatz': D('health', [480, 1110], null, 4.2, 'Medicine, travel essentials and advice from a pharmacist, just off the square.'),
    'Basler Münster': D('culture', [600, 1020], 0, 4.8, 'The red sandstone cathedral above the Rhine, with a cloister and two towers.'),
    'Pfalz': D('nature', null, 0, 4.8, 'A shaded terrace behind the Münster, looking out over the Rhine and Kleinbasel.'),
    'Mittlere Brücke': D('water', null, 0, 4.6, 'The city’s oldest Rhine crossing, with a view up and down the river.'),
    'Restaurant Löwenzorn': D('food', [690, 1380], 3, 4.5, 'Swiss dishes in a historic house in the Old Town, with a courtyard garden.'),
    'University Botanical Garden': D('nature', [480, 1080], 0, 4.6, 'A quiet garden with a tropical greenhouse, beside the Spalentor gate.'),
    'Spalentor': D('culture', null, 0, 4.7, 'A medieval city gate with a colourful tiled roof, once the road to Alsace.'),
  };
  const clockFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Zurich' });
  const hhmm = (m) => String(Math.floor(m / 60) % 24).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const PRICE = ['Free', 'Inexpensive', 'Moderate', 'Upscale'];
  for (const s of stops) {
    Object.assign(s, details[s.name]);
    s.hoursText = s.hours ? `${hhmm(s.hours[0])}–${hhmm(s.hours[1])}` : 'Open 24 hours';
    s.priceText = s.price == null ? '' : PRICE[s.price];
  }
  /** Open now? From the sample hours, in Basel time. */
  function openNow(stop, now = new Date()) {
    const h = stop.hours;
    if (!h) return { open: true, text: 'Open 24 hours' };
    const [hh, mm] = clockFmt.format(now).split(':').map(Number);
    const m = hh * 60 + mm;
    return m >= h[0] && m < h[1] ? { open: true, text: `Open · closes ${hhmm(h[1])}` } : { open: false, text: `Closed · opens ${hhmm(h[0])}` };
  }

  /* The stylised city map under the pins: SVG in the same 0–100 percent space as the stop paths, stretched to
     the map box (strokes keep their width), so HTML pins and labels sit on top at the same percentages. */
  const pts = (list) => list.map((p) => `${p.x},${p.y}`).join(' ');
  const street = (list, cls) => `<polyline points="${pts(list)}" class="${cls}" vector-effect="non-scaling-stroke"/>`;
  const MAJOR = [
    [P(18, 4), P(40, 19), P(48, 24), P(60, 31), P(72, 45), P(100, 58)],
    [hotel, P(42, 42), barfuesserplatz, P(55, 63), P(50, 80), station],
    [P(0, 57), P(28, 53), barfuesserplatz, P(60, 64), P(77, 67), P(100, 70)],
    [P(0, 94), P(27, 94), P(43, 90), station, P(73, 86), P(100, 84)],
    [P(12, 14), P(10, 32), P(10, 45), P(20, 62), P(35, 75), P(50, 80), P(68, 78), P(82, 62), P(84, 48)],
    [P(55, 2), P(70, 12), P(100, 26)],
  ];
  const MINOR = [
    [P(54, 50), museum, P(80, 58)], [hotel, P(46, 41), P(53, 44), cathedral, P(62, 39)], [hotel, P(35, 36), P(27, 37), P(20, 36), gate, P(0, 33)],
    [P(30, 38), P(28, 40), P(26, 52)], [P(62, 7), P(72, 0)], [P(76, 16), P(88, 4)], [P(66, 21), P(92, 35)], [P(86, 32), P(100, 12)],
    [schifflaende, hotel, P(36, 35)], [P(0, 75), P(20, 62)], [P(68, 78), P(78, 92)], [P(82, 62), P(100, 63)], [P(42, 42), P(30, 46), P(28, 53)],
  ];
  function mapSVG(routeStop) {
    const route = routeStop ? street(routeStop.path, 'cm-route-casing') + street(routeStop.path, 'cm-route') : '';
    return `<svg class="city-map-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <rect width="100" height="100" class="cm-land"/>
      <polygon points="30,0 100,0 100,46 75,40 62,25 49,17 42,12" class="cm-kleinbasel"/>
      <polygon points="8,17 19,15 20,27 9,28" class="cm-park"/><polygon points="36,72 47,71 45,83 37,81" class="cm-park"/>
      <polygon points="76,22 90,29 86,36 73,30" class="cm-park"/>
      <polygon points="22,-10 46,8 53,13 66,21 79,36 104,48 100,55 75,42 62,27 49,19 42,14 19,-2" class="cm-water"/>
      <rect x="0" y="96.5" width="100" height="4" class="cm-rail"/>
      ${MAJOR.map((s) => street(s, 'cm-casing')).join('')}${MINOR.map((s) => street(s, 'cm-minor')).join('')}
      ${MAJOR.map((s) => street(s, 'cm-street')).join('')}
      ${street([schifflaende, bridge, P(60, 8)], 'cm-bridge')}${street([P(70, 42), P(80, 31)], 'cm-bridge')}
      ${route}
    </svg>`;
  }
  // [text, x %, y %, style]
  const mapLabels = [
    ['Rhine', 87, 44, 'water'], ['Kleinbasel', 80, 11, 'district'], ['Altstadt', 24, 47, 'district'],
    ['Mittlere Brücke', 53, 7, ''], ['Barfüsserplatz', 41, 59, ''], ['Münsterplatz', 68, 45, ''], ['Spalentor', 10, 40, ''],
  ];

  window.BaselGuide = {
    // FHNW Campus Dreispitz stands in for the hotel (src/server/src/maps/google.ts, HOTEL). The offline
    // schematic and its walking estimates below still describe central Basel: they are the no-network fallback.
    origin: { lat: 47.5326, lng: 7.6104 },
    hotelName: 'Maison du Rhin', originName: 'Campus Dreispitz',
    hotel, station, bridge, schifflaende, barfuesserplatz, cathedral, museum, gate, stops, results,
    openNow, mapSVG, mapLabels,
  };
})();
