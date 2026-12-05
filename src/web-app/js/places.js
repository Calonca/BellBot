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

  window.BaselGuide = {
    // FHNW Campus Dreispitz stands in for the hotel (src/server/src/maps/google.ts, HOTEL). The offline
    // schematic and its walking estimates below still describe central Basel: they are the no-network fallback.
    origin: { lat: 47.5326, lng: 7.6104 },
    hotelName: 'Maison du Rhin', originName: 'Campus Dreispitz',
    hotel, station, bridge, schifflaende, barfuesserplatz, cathedral, museum, gate, stops, results,
  };
})();
