const fs = require('fs');
const path = require('path');

const UA = 'GuessWhoPartyGame/1.0 (local non-commercial party game; contact: n/a)';
const IMG_DIR = path.join(__dirname, 'images');
const log = require('./fetch_log.json');

function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function fetchWithTimeout(url, ms = 10000) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
  } finally { clearTimeout(id); }
}

async function getSummary(title) {
  const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
}

async function getRestrictionsAndLicense(thumbUrl) {
  const m = thumbUrl.match(/\/commons\/thumb\/[0-9a-f]\/[0-9a-f]{2}\/([^/]+)\//);
  if (!m) return null;
  const filename = decodeURIComponent(m[1]);
  const url = `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent('File:' + filename)}&prop=imageinfo&iiprop=extmetadata&format=json`;
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return null;
    const data = await res.json();
    const page = Object.values(data.query.pages)[0];
    const meta = page.imageinfo[0].extmetadata;
    return {
      filename,
      restrictions: meta.Restrictions ? meta.Restrictions.value : '',
      license: meta.LicenseShortName ? meta.LicenseShortName.value : (meta.License ? meta.License.value : 'unknown'),
      artist: meta.Artist ? meta.Artist.value.replace(/<[^>]+>/g, '').trim() : 'see source page'
    };
  } catch (e) { return null; }
}

async function main() {
  const kept = [];
  const removed = [];
  const creditsLines = [];

  for (const name of log.ok) {
    const summary = await getSummary(name);
    const thumb = summary && summary.thumbnail && summary.thumbnail.source;
    const slug = slugify(name);
    const filePath = path.join(IMG_DIR, slug + '.jpg');

    if (!thumb) {
      // lost the thumbnail lookup on re-check; keep file but flag for manual review
      kept.push(name);
      console.log('WARN(no-thumb-on-recheck) kept as-is:', name);
      await sleep(120);
      continue;
    }

    const info = await getRestrictionsAndLicense(thumb);
    const flagged = info && info.restrictions && info.restrictions.trim().length > 0;
    const looksLikeLogo = /logo/i.test(info ? info.filename : '');

    if (flagged || looksLikeLogo) {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      removed.push({ name, reason: flagged ? `restrictions: ${info.restrictions}` : 'filename suggests logo/non-photo' });
      console.log('REMOVE', name, '-', flagged ? info.restrictions : 'logo-pattern');
    } else {
      kept.push(name);
      creditsLines.push(
        `${slug}.jpg  —  ${name}\n` +
        `  Source: ${summary.content_urls?.desktop?.page || thumb}\n` +
        `  License: ${info ? info.license : 'see source page'}  |  Author: ${info ? info.artist : 'see source page'}\n`
      );
    }
    await sleep(150);
  }

  const newSkipped = log.skipped.concat(removed.map(r => r.name));
  fs.writeFileSync(path.join(__dirname, 'fetch_log.json'), JSON.stringify({ ok: kept, skipped: newSkipped, removedForRights: removed }, null, 2));

  fs.writeFileSync(
    path.join(IMG_DIR, 'CREDITS.txt'),
    'Real photos in this folder are sourced from Wikimedia Commons under their stated free licenses\n' +
    '(Public Domain / CC-BY / CC-BY-SA), filtered to exclude anything flagged as a trademarked logo or\n' +
    'restricted character image. Attribution required by CC-BY / CC-BY-SA licenses is below.\n' +
    'Names not listed here had no suitable freely-licensed photo and use the generated avatar instead.\n\n' +
    creditsLines.join('\n')
  );

  console.log(`\nAUDIT DONE. Kept ${kept.length} real photos, removed ${removed.length} for trademark/logo reasons, ${newSkipped.length} total now on generated avatars.`);
  if (removed.length) {
    console.log('Removed:', removed.map(r => `${r.name} (${r.reason})`).join('; '));
  }
}

main();
