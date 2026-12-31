// Bundled to public/js/extract.bundle.js (npm run build:extract).
// Exposes the Matroska subtitle extractor to the panel without any CDN.
import { openMkv } from 'mkv-subs';
window.__mkvSubs = { openMkv };
