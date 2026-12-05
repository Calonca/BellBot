/* Google Maps for the hosted guest tablet. Each open sheet owns one map and one active route. */
(() => {
  'use strict';
  let sdk, active;
  let authFailed = false;
  window.gm_authFailure = () => {
    authFailed = true;
    if (active) active.fail();
  };

  async function load() {
    const response = await fetch('/api/maps/config', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('Map configuration unavailable');
    const { browserKey } = await response.json();
    if (!browserKey) throw new Error('Map unavailable');
    if (!window.google?.maps?.importLibrary) {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        const timer = setTimeout(() => reject(new Error('Map took too long to load')), 12000);
        window.bellbotMapsLoaded = () => { clearTimeout(timer); resolve(); };
        script.onerror = () => { clearTimeout(timer); reject(new Error('Map unavailable')); };
        script.async = true;
        script.src = 'https://maps.googleapis.com/maps/api/js?' + new URLSearchParams({
          key: browserKey, loading: 'async', v: 'weekly', callback: 'bellbotMapsLoaded',
        });
        document.head.appendChild(script);
      });
    }
    const [{ Map }, { AdvancedMarkerElement }] = await Promise.all([
      google.maps.importLibrary('maps'), google.maps.importLibrary('marker'),
    ]);
    return { Map, AdvancedMarkerElement };
  }

  // `serverPath`: the route the server already fetched (Routes API, server key), drawn as is. Live places
  // never use the browser Routes library, so the page makes no second, separately billed route request.
  function attach(sheet, slot, matches, selected, walking, refresh, pick, serverPath) {
    if (!sheet.live) {
      const view = sheet.live = {
        status: 'loading', node: document.createElement('div'), polylines: [], markers: [], route: null,
        fail() { view.status = 'offline'; if (active === view) refresh(); },
      };
      active = view;
      view.node.className = 'google-map';
      view.node.setAttribute('aria-label', 'Google map around the hotel');
      if (!sdk) sdk = load().catch((error) => { sdk = null; throw error; });
      sdk.then(({ Map, AdvancedMarkerElement }) => {
        if (active !== view || authFailed) return view.fail();
        view.status = 'ready';
        slot.replaceChildren(view.node);
        view.map = new Map(view.node, { center: BaselGuide.origin, zoom: 15, mapId: 'DEMO_MAP_ID',
          renderingType: 'RASTER', mapTypeControl: false, streetViewControl: false, fullscreenControl: false });
        view.Marker = AdvancedMarkerElement;
        new AdvancedMarkerElement({ map: view.map, position: BaselGuide.origin, title: BaselGuide.originName });
        refresh();
      }).catch(() => view.fail());
      return;
    }
    const view = sheet.live;
    active = view;
    if (view.status !== 'ready') return;
    slot.replaceChildren(view.node);
    // Live results arrive after the map: markers follow whatever the sheet lists now.
    const matchKey = matches.map((s) => s.id).join('|');
    const markersChanged = view.matchKey !== matchKey;
    if (markersChanged) {
      view.matchKey = matchKey;
      for (const marker of view.markers) marker.map = null;
      view.markers = matches.map((stop) => {
        const marker = new view.Marker({ map: view.map, position: stop.location, title: stop.name });
        marker.addListener('click', () => pick(stop.id));
        return marker;
      });
    }
    const selection = selected?.id || '';
    const request = walking ? selection : '';
    const drawn = serverPath ? serverPath.length : 0;
    if (!markersChanged && view.selection === selection && view.request === request && view.picked === sheet.selection && view.drawn === drawn) return;
    view.drawn = drawn;
    view.picked = sheet.selection;
    view.selection = selection;
    view.request = request;
    view.route = null;
    view.routeError = false;
    for (const line of view.polylines) line.setMap(null);
    view.polylines = [];
    const bounds = new google.maps.LatLngBounds();
    bounds.extend(BaselGuide.origin);
    for (const stop of selected && (walking || sheet.selection) ? [selected] : matches) bounds.extend(stop.location);
    if (matches.length) view.map.fitBounds(bounds, 48);
    if (!request) return;
    if (selected.live) {
      if (!serverPath?.length) return;
      const line = new google.maps.Polyline({ path: serverPath, strokeColor: '#125e4f', strokeWeight: 5, strokeOpacity: 0.9, map: view.map });
      view.polylines = [line];
      const fit = new google.maps.LatLngBounds();
      for (const point of serverPath) fit.extend(point);
      view.map.fitBounds(fit, 40);
      return;
    }
    const revision = view.revision = (view.revision || 0) + 1;
    const current = () => active === view && view.request === request && revision === view.revision && view.status === 'ready';
    (async () => {
      const { Route } = await google.maps.importLibrary('routes');
      if (!current()) return;
      const { routes } = await Route.computeRoutes({
        origin: BaselGuide.origin, destination: selected.location, travelMode: 'WALKING', language: 'en',
        fields: ['path', 'viewport', 'legs', 'localizedValues', 'warnings'],
      });
      if (!current()) return;
      if (!routes?.length) throw new Error('No pedestrian route found');
      view.route = routes[0];
      view.polylines = view.route.createPolylines();
      for (const line of view.polylines) line.setMap(view.map);
      if (view.route.viewport) view.map.fitBounds(view.route.viewport, 40);
      refresh();
    })().catch(() => { if (current()) { view.route = null; view.routeError = true; refresh(); } });
  }
  window.BellBotMaps = { attach, close() { active = null; } };
})();
