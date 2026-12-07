/* RideMitra Google Maps integration: Places (New) + Routes library. */
(function () {
  "use strict";
  const CONFIG = {
    find: { from: "searchFrom", to: "searchTo", map: "rmFindRouteMap", status: "rmFindMapStatus", result: "rmFindMapResult", box: "rmFindMapBox" },
    offer: { from: "postFrom", to: "postTo", map: "rmOfferRouteMap", status: "rmOfferMapStatus", result: "rmOfferMapResult", box: "rmOfferMapBox" }
  };
  const state = {
    ready: null, libraries: null, maps: { find: null, offer: null },
    polylines: { find: null, offer: null }, markers: { find: [], offer: [] },
    places: {}, timers: { find: null, offer: null }
  };
  const $ = id => document.getElementById(id);
  const setStatus = (kind, message) => { const el = $(CONFIG[kind].status); if (el) el.textContent = message; };

  function loadGoogleMaps() {
    if (state.ready) return state.ready;
    state.ready = new Promise((resolve, reject) => {
      const key = String(window.RIDEMITRA_GOOGLE_MAPS_API_KEY || "").trim();
      if (!key || key === "YOUR_GOOGLE_MAPS_API_KEY") {
        reject(new Error("Google Maps API key is not configured yet. Add it in assets/google-maps-config.js."));
        return;
      }
      const callback = "__rideMitraGoogleMapsReady";
      window[callback] = () => resolve();
      const script = document.createElement("script");
      script.src = "https://maps.googleapis.com/maps/api/js?key=" + encodeURIComponent(key) + "&v=weekly&loading=async&callback=" + callback;
      script.async = true;
      script.onerror = () => reject(new Error("Google Maps could not load. Check the API key, billing and enabled APIs."));
      document.head.appendChild(script);
    }).then(async () => {
      const [maps, places, routes, marker] = await Promise.all([
        google.maps.importLibrary("maps"),
        google.maps.importLibrary("places"),
        google.maps.importLibrary("routes"),
        google.maps.importLibrary("marker")
      ]);
      state.libraries = { ...maps, ...places, ...routes, ...marker };
      return state.libraries;
    });
    return state.ready;
  }

  function setupMap(kind) {
    const cfg = CONFIG[kind], el = $(cfg.map);
    if (!el) return null;
    if (!state.maps[kind]) {
      state.maps[kind] = new google.maps.Map(el, {
        center: { lat: 22.9734, lng: 78.6569 }, zoom: 5,
        mapTypeId: "roadmap", mapTypeControl: false,
        streetViewControl: false, fullscreenControl: false,
        clickableIcons: true, gestureHandling: "greedy",
        mapId: "DEMO_MAP_ID"
      });
    }
    google.maps.event.trigger(state.maps[kind], "resize");
    return state.maps[kind];
  }

  function placeInput(id) {
    const original = $(id);
    if (!original || original.dataset.googlePlacesReady === "1") return;
    original.dataset.googlePlacesReady = "1";
    const wrapper = document.createElement("div");
    wrapper.className = "rm-google-place-wrap";
    original.parentNode.insertBefore(wrapper, original);
    original.type = "hidden";
    wrapper.appendChild(original);
    loadGoogleMaps().then(({ PlaceAutocompleteElement }) => {
      if (!original.isConnected) return;
      const widget = new PlaceAutocompleteElement({ includedRegionCodes: ["in"] });
      widget.placeholder = id === "searchFrom" || id === "postFrom" ? "Search pickup city, area or landmark" : "Search drop city, area or landmark";
      widget.className = "rm-google-place-input";
      wrapper.appendChild(widget);
      widget.addEventListener("gmp-select", async event => {
        try {
          const place = event.placePrediction.toPlace();
          await place.fetchFields({ fields: ["id", "displayName", "formattedAddress", "location", "viewport"] });
          if (!place.location) throw new Error("Selected place has no map location.");
          original.value = place.formattedAddress || place.displayName || "";
          original.dataset.rmLat = String(place.location.lat());
          original.dataset.rmLon = String(place.location.lng());
          original.dataset.rmPlaceId = place.id || "";
          state.places[id] = place;
          original.dispatchEvent(new Event("input", { bubbles: true }));
          original.dispatchEvent(new Event("change", { bubbles: true }));
          const kind = id.startsWith("search") ? "find" : "offer";
          const otherId = id === CONFIG[kind].from ? CONFIG[kind].to : CONFIG[kind].from;
          if (state.places[otherId]) {
            clearTimeout(state.timers[kind]);
            state.timers[kind] = setTimeout(() => window.calculateRideMitraMapRoute(kind), 200);
          } else {
            setStatus(kind, "Pickup/drop selected. Now select the other location.");
          }
        } catch (error) {
          const kind = id.startsWith("search") ? "find" : "offer";
          setStatus(kind, error.message || "Could not read the selected place.");
        }
      });
      widget.addEventListener("input", () => {
        original.value = "";
        delete original.dataset.rmLat; delete original.dataset.rmLon; delete original.dataset.rmPlaceId;
        delete state.places[id];
      });
    }).catch(error => {
      const kind = id.startsWith("search") ? "find" : "offer";
      setStatus(kind, error.message);
    });
  }

  async function route(kind) {
    const cfg = CONFIG[kind], from = $(cfg.from), to = $(cfg.to);
    const box = $(cfg.box), button = box && box.querySelector(".rm-map-route-btn");
    const result = $(cfg.result);
    if (!from || !to || !from.value.trim() || !to.value.trim()) {
      setStatus(kind, "Select both pickup and drop locations from Google suggestions first.");
      return;
    }
    const origin = state.places[cfg.from], destination = state.places[cfg.to];
    if (!origin || !destination) {
      setStatus(kind, "Please choose both locations from the Google suggestions list.");
      return;
    }
    if (button) { button.disabled = true; button.textContent = "Calculating Google road route…"; }
    setStatus(kind, "Calculating Google driving route with traffic-aware ETA…");
    if (result) result.textContent = "";
    try {
      const { Route } = await loadGoogleMaps();
      const response = await Route.computeRoutes({
        origin, destination,
        travelMode: "DRIVING",
        routingPreference: "TRAFFIC_AWARE",
        departureTime: new Date(),
        units: "METRIC",
        fields: ["path", "distanceMeters", "durationMillis"]
      });
      const routeData = response.routes && response.routes[0];
      if (!routeData || !routeData.path || !routeData.path.length) throw new Error("Google Maps could not find a driving route for these locations.");
      const map = setupMap(kind);
      if (!map) throw new Error("Map display area is missing.");
      if (state.polylines[kind]) state.polylines[kind].setMap(null);
      state.markers[kind].forEach(marker => marker.map = null);
      state.markers[kind] = [];
      state.polylines[kind] = new google.maps.Polyline({
        path: routeData.path, geodesic: true, strokeColor: "#16a34a",
        strokeOpacity: 0.95, strokeWeight: 6, map
      });
      const { AdvancedMarkerElement } = await loadGoogleMaps();
      state.markers[kind].push(new AdvancedMarkerElement({ map, position: origin.location, title: "Pickup" }));
      state.markers[kind].push(new AdvancedMarkerElement({ map, position: destination.location, title: "Drop" }));
      const bounds = new google.maps.LatLngBounds();
      routeData.path.forEach(point => bounds.extend(point));
      map.fitBounds(bounds, 28);
      const km = Number(routeData.distanceMeters || 0) / 1000;
      const mins = Math.max(1, Math.round(Number(routeData.durationMillis || 0) / 60000));
      const duration = mins >= 60 ? Math.floor(mins / 60) + "h " + (mins % 60 ? mins % 60 + "m" : "") : mins + " min";
      if (result) result.textContent = "Google road distance: " + km.toFixed(1) + " km · Traffic-aware ETA: " + duration;
      setStatus(kind, "Green line shows the Google driving route. ETA uses current traffic conditions.");
      if (kind === "offer") {
        const distanceInput = $("tripDistanceKm");
        if (distanceInput) {
          distanceInput.value = km.toFixed(1);
          distanceInput.dispatchEvent(new Event("input", { bubbles: true }));
          if (typeof window.calculateTripEstimate === "function") window.calculateTripEstimate();
        }
      }
      if (button) button.textContent = "↻ Recalculate Google Route";
    } catch (error) {
      setStatus(kind, error.message || "Unable to calculate Google route.");
      if (button) button.textContent = "Try Route Again";
    } finally {
      if (button) button.disabled = false;
    }
  }
  window.calculateRideMitraMapRoute = route;

  function init() {
    ["searchFrom", "searchTo", "postFrom", "postTo"].forEach(placeInput);
    Object.keys(CONFIG).forEach(kind => {
      const box = $(CONFIG[kind].box);
      if (box) box.addEventListener("click", () => setTimeout(() => {
        if (state.maps[kind]) google.maps.event.trigger(state.maps[kind], "resize");
      }, 150));
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
