# Skyward ✈️

A free, private **flight tracker & plane-spotting logbook** — a Progressive Web App
(PWA) that installs to an iPhone (or Android) home screen and behaves like a native
app. Built for plane spotters and student pilots.

No account, no ads, no App Store, no cost. Your logbook lives **on your phone**.

## What it does

- **Map** — live aircraft around you (or anywhere you search), colored by altitude
  and rotated to heading, each with its **own silhouette** — airliner, light prop,
  helicopter, glider, balloon, drone, airport vehicle. Tap one for callsign,
  registration, type, a **real photo of that aircraft** (planespotters.net,
  credited), altitude, speed, heading, distance, and its **route** (from → to
  airport) when known.
- **Ride along** 🎥 — tap **Ride** on any airborne plane and fly with it over the
  satellite view until it lands. The camera glides with the flight (dead-reckoned
  between updates), a HUD shows altitude / speed / vertical rate / phase
  (climbing → cruising → approach → landed), and all other traffic shrinks to
  distant altitude-colored dots — tap a dot to see who it is and **hop on**.
  A landing banner shows how far you rode; the ride ends itself after touchdown
  or if the signal is lost.
- **Search anything** — a city, an airport (ICAO/IATA), or a **flight number /
  callsign / tail number** jumps straight to that plane. Or drag the map and tap
  **Search this area**, and set the scan radius (25–250 nm).
- **Follow a flight** — tap **Follow** on any aircraft and the map tracks it live.
- **Sky View** — a 🔭 point-your-phone-at-the-sky finder that places each plane at
  its real bearing and elevation using the phone's compass.
- **Overhead** — a live list of nearby aircraft, closest first, with type filters.
- **Weather** — current conditions, forecast, and VFR/MVFR/IFR flight rules for
  your home field (via weather.gov).
- **Logbook** — save any plane you spot; running stats for total, unique aircraft,
  this month, and top type. Stays on your device.
- **Pilot corner** — a NATO phonetic speller and an **offline METAR decoder**
  (raw report → plain English; works with no signal).
- **Make it yours** — Settings tab: home airport, scan radius, **map style**
  (dark / light / satellite), 6 color themes, and your name.

## How the data works (why it's free)

| Source | Used for | Cost |
|--------|----------|------|
| [airplanes.live](https://airplanes.live) | live aircraft near a point | free, no key |
| [hexdb.io](https://hexdb.io) | flight routes + airport lookup | free, no key |
| [weather.gov](https://www.weather.gov/documentation/services-web-api) | conditions + forecast | free, no key |
| [Nominatim / OpenStreetMap](https://nominatim.org) | city/place search | free, no key |
| [planespotters.net](https://www.planespotters.net/photo/api) | aircraft photos (credited + linked) | free, no key |
| [Esri World Imagery](https://www.arcgis.com/home/item.html?id=10df2279f9684e4a9f6a7f08febac2a9) | satellite map tiles | free, no key |

All allow direct browser calls (CORS), so there is **no backend to run or pay for**.

## Why not just use a paid tracker?

Skyward is built to cover the plane-spotter / student-pilot use case *without* the
things that make big trackers annoying:

| | Skyward | Typical paid tracker |
|---|---|---|
| Ads | none, ever | full-screen / video ads on free tier |
| Account | none | often required |
| Cost | free | core features behind a subscription |
| Offline | app shell + logbook + METAR work offline | no |
| Spotting logbook | built in | not offered |
| Point-at-sky AR | free | usually a paid feature |
| Pilot tools (METAR decoder, phonetic, flight rules) | built in | no |
| Military / less-common aircraft | shown (ADS-B) | often filtered out |

It won't have 365-day playback or 3D cockpit view — that's not the point. The point
is a fast, clean, free tool you actually own.

## Run it locally

```powershell
cd D:\AI\Skyward
python -m http.server 8080
# open http://localhost:8080 in a browser
```

Geolocation and "Add to Home Screen" need a **secure origin** — `localhost` counts,
and any real deploy below is HTTPS.

## Hosting

**Live at:** <https://skyward.tyler-jaron10.workers.dev/> — Cloudflare Workers
(static assets), connected to this GitHub repo. Free plan: **unlimited bandwidth
and requests**, no usage credits, no card. Pushing to `main` redeploys.

Previously on Netlify Drop — retired because Netlify's free plan meters usage
credits (15/production deploy, 20/GB from a 300/month pool) and pauses the site
when they run out.

### Installing on the iPhone
1. Open the link in **Safari** (must be Safari, not Chrome, for iOS install).
2. Tap the **Share** button → **Add to Home Screen** → *Add*.
3. Launch it from the home screen — full-screen, its own icon, no browser bars.
4. First launch asks for **location** — tap Allow so it can show planes near you.

## Ideas for later

- "Aircraft types collected" achievements; photos attached to logbook entries.
- Airline logos and airport overlays on the map.
- Share a spotted plane as an image card.

Done since v1: live weather, type filters, Sky View AR finder, location **and
flight-number** search, follow-a-flight, adjustable scan radius, map styles
(dark/light/satellite), changeable home airport, themes, **per-type aircraft
icons** (airliner/GA/heli/glider/balloon/drone), **aircraft photos** in the
detail card (planespotters.net allows browser CORS after all — no proxy needed),
and **Ride-along mode** (satellite follow-cam until landing, with hop-on dots).

---
*Built 2026-07-11. Pure static PWA — HTML/CSS/JS, no framework, no server.*
