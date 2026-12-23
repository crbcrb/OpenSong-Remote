# OpenSong Remote

Web-based remote control for [OpenSong](https://www.opensong.org).

## Folder Structure

Everything needed to run or deploy the website lives inside [`src/`](src/):

- `src/index.html` — Application shell and pages (Service, Slides, Live control, Remote screen, Presentations, Insert song, Alert, Settings, Info)
- `src/files/` — Stylesheets, scripts, and images
- `src/locales/` — Translations (`en` default, `de`, `nl`)

## Running Locally (Recommended)

Serve the `src/` directory over HTTP on your local network so browsers can connect directly to OpenSong's Automation API (`http://` and `ws://`) without mixed-content blocking:

```bash
python3 -m http.server 8000 --directory src
```

## Deploying to Cloudflare Pages

Upload the `src/` directory as a static site (no build command; output directory `src`).

> **Note:** Cloudflare Pages serves over `https://`, while OpenSong's built-in remote control server uses plain `http://` and `ws://`. Modern browsers block mixed content from `https://` to local LAN IPs unless OpenSong is placed behind an HTTPS/WSS reverse proxy or the browser explicitly allows insecure content for that origin.
