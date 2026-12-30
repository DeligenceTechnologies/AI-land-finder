import { useEffect, useRef } from "react";
import "leaflet/dist/leaflet.css";

const START = { center: [39.5, -98.35], zoom: 4 };

// A street map with one pin: click to drop it, drag to move it.
// pin: { lat, lon } or null. onPin gets the spot the user chose. bbox: the place
// to show while there is no pin, as [south, north, west, east].
export default function PinMap({ pin, onPin, bbox }) {
  const box = useRef(null);
  const live = useRef({});
  const latest = useRef({});
  latest.current = { pin, onPin, bbox };

  function draw() {
    const { L, map } = live.current;
    const { pin, bbox } = latest.current;
    if (!map) return;
    if (!pin) {
      live.current.marker?.remove();
      live.current.marker = null;
      if (bbox) map.fitBounds([[bbox[0], bbox[2]], [bbox[1], bbox[3]]]);
      return;
    }
    const at = [pin.lat, pin.lon];
    if (live.current.marker) live.current.marker.setLatLng(at);
    else {
      const icon = L.divIcon({
        className: "",
        iconSize: [36, 36],
        iconAnchor: [18, 34],
        html: '<svg width="36" height="36" viewBox="0 0 24 24" fill="#2563eb" stroke="#fff" stroke-width="1.5"><path d="M12 22s-7-6.2-7-12a7 7 0 0 1 14 0c0 5.8-7 12-7 12z"/><circle cx="12" cy="10" r="2.5" fill="#fff"/></svg>',
      });
      live.current.marker = L.marker(at, { icon, draggable: true, alt: "Property pin" }).addTo(map);
      live.current.marker.on("dragend", (e) => choose(e.target.getLatLng()));
    }
    // A pin the user dropped is already in view; one from an address may not be.
    if (!pin.dropped) map.setView(at, 17);
  }

  function choose(latlng) {
    const { lat, lng } = latlng.wrap();
    latest.current.onPin({ lat, lon: lng });
  }

  useEffect(() => {
    let gone = false;
    let resize;
    // Leaflet needs the browser's window, so it is loaded here, not on the server.
    import("leaflet").then(({ default: L }) => {
      if (gone) return;
      const map = L.map(box.current).setView(START.center, START.zoom);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "&copy; OpenStreetMap contributors" }).addTo(map);
      map.on("click", (e) => choose(e.latlng));
      live.current = { L, map };
      // The map has no size while its tab is hidden.
      resize = new ResizeObserver(() => map.invalidateSize());
      resize.observe(box.current);
      draw();
    });
    return () => {
      gone = true;
      resize?.disconnect();
      live.current.map?.remove();
      live.current = {};
    };
  }, []);

  useEffect(draw, [pin, bbox]);

  // "isolate" keeps Leaflet's high z-indexes under the page header.
  return <div ref={box} role="application" aria-label="Map: click to drop a pin on the property" className="isolate h-80 w-full rounded-xl border border-line lg:h-96" />;
}
