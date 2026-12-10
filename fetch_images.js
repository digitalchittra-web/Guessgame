const fs = require('fs');
const path = require('path');

const UA = 'GuessWhoPartyGame/1.0 (local personal-use party game; contact: n/a)';
const IMG_DIR = path.join(__dirname, 'images');

function loadCategoryDefs() {
  const html = fs.readFileSync(path.join(__dirname, 'guess.html'), 'utf8');
  const block = html.match(/const CATEGORY_DEFS = \[[\s\S]*?\n  \];/)[0];
  const mod = { exports: {} };
  new Function('module', 'exports', block + '\nmodule.exports = CATEGORY_DEFS;')(mod, mod.exports);
  return mod.exports;
}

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

// Transient rate-limiting/network hiccups should never be treated as a rights rejection --
// retry with backoff (honoring Retry-After on 429s) before giving up.
async function fetchJSONWithRetry(url, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchWithTimeout(url);
      if (res.ok) return await res.json();
      if (res.status === 404) return null; // genuinely doesn't exist, don't retry
      if (res.status === 429) {
        const retryAfter = parseInt(res.headers.get('retry-after') || '3', 10);
        await sleep((retryAfter + 1) * 1000);
        continue;
      }
    } catch (e) { /* fall through to retry */ }
    if (i < attempts - 1) await sleep(700 * (i + 1));
  }
  return undefined; // undefined = couldn't resolve after retries, distinct from null = confirmed absent
}

async function getSummary(title) {
  const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
  return fetchJSONWithRetry(url);
}

async function searchTitle(query) {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=1`;
  const data = await fetchJSONWithRetry(url);
  return data?.query?.search?.[0]?.title || null;
}

// A few common/short names collide with unrelated Wikipedia articles (e.g. "Ram" ->
// Random-access memory, "Laxman" -> the cricketer VVS Laxman instead of the Ramayana
// figure). Force the correct article title for known cases rather than trusting the
// direct/search lookup, which silently "succeeds" on the wrong topic.
const WIKI_TITLE_OVERRIDES = {
  'Ram': 'Rama',
  'Ravan': 'Ravana',
  'Laxman': 'Lakshmana',
  // Bare single-word band/stage names that collide with a far more common Wikipedia
  // topic of the same word (a royal title, the bird, the painting) -- forcing the
  // specific disambiguated article fixes both the lookup AND the Commons-search
  // fallback, since both reuse this same override as their search term.
  'Lisa': 'Lisa (rapper)',
  'Queen': 'Queen (band)',
  'Eagles': 'Eagles (band)',
  'Pritam': 'Pritam (composer)'
};

async function getCommonsThumb(name) {
  const lookupName = WIKI_TITLE_OVERRIDES[name] || name;
  let summary = await getSummary(lookupName);
  if (!summary || summary.type === 'disambiguation' || !summary.thumbnail) {
    const found = await searchTitle(lookupName);
    // Wikipedia's fuzzy search can drift to a more famous unrelated person who shares
    // a word (e.g. searching "Mamata Sharma" returned "Mamata Banerjee") -- only trust
    // the search result if it's not an explicit override and actually looks related.
    if (found && (WIKI_TITLE_OVERRIDES[name] || looksRelevant(lookupName, found))) {
      summary = await getSummary(found);
    }
  }
  if (!summary || !summary.thumbnail) return null;
  if (!WIKI_TITLE_OVERRIDES[name] && !looksRelevant(lookupName, summary.title)) return null;
  const src = summary.thumbnail.source;
  if (!src.includes('/wikipedia/commons/')) return null; // fair-use local upload, skip
  return { src, pageUrl: summary.content_urls?.desktop?.page || null };
}

const JUNK_FILENAME = /logo|flag|map|diagram|icon|coat[_ ]of[_ ]arms|signature|seal\.|emblem|statue|sculpture|wax[_ ]figure/i;

// Commons/Wikipedia search relevance can be loose for common names -- it matched
// "Ravan" to a photo of Mount Ararat, "Paul Shah" to an unrelated "Nadine Shah", and
// "Mamata Sharma" to the (far more famous, unrelated) politician "Mamata Banerjee" --
// a shared single word was enough to pass a looser "any word" check. Honorifics are
// stripped first so "Queen Elizabeth II" still matches a title of just "Elizabeth II".
// Every remaining significant word must then match: a false negative (missing a real
// match, falls back to generated avatar) is far better than a false positive
// (confidently showing a completely different person's face).
const HONORIFICS = new Set(['queen','king','prince','princess','pope','sir','dame','saint','st','dr','lord','lady']);
function looksRelevant(name, text) {
  const nameWords = name.toLowerCase().split(/\s+/)
    .filter(w => w.length >= 4 && !HONORIFICS.has(w));
  if (nameWords.length === 0) return true; // nothing left to check, don't block
  const textWords = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter(Boolean);
  if (nameWords.length === 1) return textWords.some(tw => tw.includes(nameWords[0]));

  // Multi-word names: all words must appear, AND close together -- a long caption can
  // separately mention two different people (e.g. "Anand Sharma and ... Mamata Banerjee")
  // whose names happen to each contain one of our target's two words. Require the words
  // to occur within a tight window of each other, as a real name phrase would.
  const positionsByWord = nameWords.map(nw => {
    const idxs = [];
    textWords.forEach((tw, i) => { if (tw.includes(nw)) idxs.push(i); });
    return idxs;
  });
  if (positionsByWord.some(idxs => idxs.length === 0)) return false;

  for (const start of positionsByWord[0]) {
    let last = start;
    let ok = true;
    for (let i = 1; i < positionsByWord.length; i++) {
      const next = positionsByWord[i].find(p => p > last && p - last <= 3);
      if (next === undefined) { ok = false; break; }
      last = next;
    }
    if (ok) return true;
  }
  return false;
}

// Fallback for names whose Wikipedia article either doesn't exist, has no infobox
// thumbnail, or uses a non-free local image: search Commons' own File: namespace
// directly. A person can easily have multiple freely-licensed photos on Commons
// that never got set as their Wikipedia infobox image.
async function searchCommonsFilenames(name) {
  const lookupName = WIKI_TITLE_OVERRIDES[name] || name;
  const url = `https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(lookupName)}&srnamespace=6&format=json&srlimit=6`;
  const data = await fetchJSONWithRetry(url);
  const results = data?.query?.search || [];
  return results
    .map(r => r.title.replace(/^File:/, ''))
    .filter(f => !JUNK_FILENAME.test(f))
    .filter(f => looksRelevant(lookupName, f));
}

// Given a bare Commons filename (no "File:" prefix), fetch both its direct image URL
// and its license/restrictions metadata in one call.
async function getFileInfoByName(filename) {
  const url = `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent('File:' + filename)}&prop=imageinfo&iiprop=url|extmetadata&format=json`;
  const data = await fetchJSONWithRetry(url);
  if (!data) return { unresolved: true };
  const page = Object.values(data.query.pages)[0];
  if (!page.imageinfo) return { unresolved: true };
  const info = page.imageinfo[0];
  const meta = info.extmetadata;
  return {
    filename,
    directUrl: info.url,
    license: meta.LicenseShortName ? meta.LicenseShortName.value : (meta.License ? meta.License.value : 'unknown'),
    artist: meta.Artist ? meta.Artist.value.replace(/<[^>]+>/g, '').trim() : 'see source page',
    restrictions: (meta.Restrictions ? meta.Restrictions.value : '').trim()
  };
}

async function getLicenseInfo(thumbUrl) {
  // Handles both URL shapes Wikipedia's API returns: the scaled-thumbnail path
  // (.../commons/thumb/x/xx/Name.jpg/330px-Name.jpg) and the direct/unscaled path
  // (.../commons/x/xx/Name.jpg) used for some images (e.g. "thumbnail_unscaled").
  const m = thumbUrl.match(/\/commons\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?]+)/);
  if (!m) return { unresolved: true };
  const filename = decodeURIComponent(m[1]);
  const url = `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent('File:' + filename)}&prop=imageinfo&iiprop=extmetadata&format=json`;
  const data = await fetchJSONWithRetry(url);
  if (!data) return { unresolved: true };
  const page = Object.values(data.query.pages)[0];
  if (!page.imageinfo) return { unresolved: true };
  const meta = page.imageinfo[0].extmetadata;
  return {
    filename,
    license: meta.LicenseShortName ? meta.LicenseShortName.value : (meta.License ? meta.License.value : 'unknown'),
    artist: meta.Artist ? meta.Artist.value.replace(/<[^>]+>/g, '').trim() : 'see source page',
    restrictions: (meta.Restrictions ? meta.Restrictions.value : '').trim()
  };
}

// Policy: keep real photographs (empty restriction, or "personality" -- a real person's
// publicity-rights caution, acceptable for this private non-commercial use). Reject logos
// and "trademarked" character-design hits -- those aren't photos of a person at all.
function isAcceptable(info) {
  if (!info || info.unresolved) return false;
  if (/logo/i.test(info.filename || '')) return false;
  if (info.restrictions === '' || info.restrictions.toLowerCase() === 'personality') return true;
  return false;
}

// Commons occasionally serves a non-image file at a URL that otherwise looked like a
// photo (an Ogg audio clip and a DjVu document both slipped through once, saved as
// ".jpg" with nothing catching it). Check the actual magic bytes before trusting a
// download, regardless of what the URL or metadata claimed it was.
function looksLikeRealImage(buf) {
  if (buf.length < 12) return false;
  const b = buf;
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return true; // JPEG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return true; // PNG
  if (b.slice(0,4).toString('ascii') === 'RIFF' && b.slice(8,12).toString('ascii') === 'WEBP') return true; // WebP
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true; // GIF
  return false;
}

async function downloadImage(url, destPath) {
  try {
    const res = await fetchWithTimeout(url, 15000);
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!looksLikeRealImage(buf)) return false;
    fs.writeFileSync(destPath, buf);
    return true;
  } catch (e) { return false; }
}

async function main() {
  const CATEGORY_DEFS = loadCategoryDefs();
  const allNames = [];
  CATEGORY_DEFS.forEach(cat => cat.names.forEach(n => allNames.push(n)));

  // Fictional/corporate characters (Cartoons & Fiction, Desi TV & Film) are excluded from
  // automated fetching. This WAS tried once, trusting isAcceptable()'s "trademarked"/logo
  // filter -- it failed badly: of 43 "OK" matches, 39 were wrong (homonym collisions like
  // "The Flash" -> a camera flash, "Shaktiman" -> an Indian Army truck, "Pluto" -> the dwarf
  // planet, "Elsa" -> a baby-name popularity graph; costume/cosplay/statue photos of the
  // trademarked design that Commons simply didn't tag "trademarked"; and official studio
  // posters like the 1989 Batman film tagged just "Public domain"). The filter that reliably
  // catches real people's wrong matches (Mamata Sharma, Nabin K.C.) is not reliable here,
  // because fictional-character names collide with unrelated real-world nouns far more than
  // personal names do, and corporate-character images are inconsistently rights-tagged.
  // Jack Sparrow and Winnie-the-Pooh remain as individually hand-verified exceptions,
  // already recorded in fetch_log.json's "ok" list; Sherlock Holmes, Puss in Boots,
  // Aladdin, and Peter Pan were added as a one-off after manually confirming each is a
  // genuinely public-domain 19th/early-20th-century illustration of the character.
  // Jesus Christ stays on the generated avatar for a factual reason, not a taste call --
  // no authentic photograph exists (predates photography).
  const NO_PHOTO_BY_DESIGN = new Set(['Jesus Christ']);
  // These have produced a WRONG match via the Commons-search fallback (free-text search
  // over arbitrary uploader captions has no way to tell the right subject from an
  // unrelated file that happens to share the same caption word) -- excluded so
  // re-running the fetch doesn't keep generating new wrong matches that need
  // re-verifying from scratch each time. Harambe/Keyboard Cat: a cluttered zoo memorial
  // board / random unrelated kittens. PSY: matched a beach scene, and the Wikipedia
  // infobox candidate itself is filename-flagged as a logo. Pink Floyd: matched an
  // unrelated event tent/dome, and the bare title isn't ambiguous so there's no
  // disambiguated override to redirect it to.
  const UNRELIABLE_SEARCH = new Set(['Harambe', 'Keyboard Cat', 'PSY', 'Pink Floyd']);
  const fetchableNames = CATEGORY_DEFS.filter(cat => cat.key !== 'cartoons' && cat.key !== 'desi')
    .reduce((acc, cat) => acc.concat(cat.names), [])
    .filter(n => !NO_PHOTO_BY_DESIGN.has(n) && !UNRELIABLE_SEARCH.has(n));

  const log = fs.existsSync(path.join(__dirname, 'fetch_log.json'))
    ? JSON.parse(fs.readFileSync(path.join(__dirname, 'fetch_log.json'), 'utf8'))
    : { ok: [], skipped: [] };

  const alreadyOk = new Set(log.ok);
  // Process: anything never attempted before, PLUS a retry of previously-skipped names
  // (some may have failed due to a title-match miss rather than a genuine rights issue).
  const toProcess = fetchableNames.filter(n => !alreadyOk.has(n));

  const newlyOk = [];
  const stillSkipped = [];
  const creditsAppend = [];

  for (const name of toProcess) {
    let resolved = false;

    // Strategy 1: the person's current Wikipedia infobox photo.
    const found = await getCommonsThumb(name);
    if (found) {
      const info = await getLicenseInfo(found.src);
      if (isAcceptable(info)) {
        const slug = slugify(name);
        const ok = await downloadImage(found.src, path.join(IMG_DIR, slug + '.jpg'));
        if (ok) {
          newlyOk.push(name);
          creditsAppend.push(
            `${slug}.jpg  —  ${name}\n` +
            `  Source: ${found.pageUrl || found.src}\n` +
            `  License: ${info.license}  |  Author: ${info.artist}` +
            (info.restrictions ? `  |  Commons note: ${info.restrictions}` : '') + `\n`
          );
          console.log('OK    ' + name);
          resolved = true;
        }
      }
    }

    // Strategy 2: no usable infobox photo -- search Commons' own File: namespace
    // directly. The person may have other freely-licensed photos there that were
    // just never set as their Wikipedia infobox image.
    if (!resolved) {
      const candidates = await searchCommonsFilenames(name);
      for (const filename of candidates) {
        const info = await getFileInfoByName(filename);
        if (isAcceptable(info) && info.directUrl) {
          const slug = slugify(name);
          const ok = await downloadImage(info.directUrl, path.join(IMG_DIR, slug + '.jpg'));
          if (ok) {
            newlyOk.push(name);
            creditsAppend.push(
              `${slug}.jpg  —  ${name}\n` +
              `  Source: https://commons.wikimedia.org/wiki/File:${encodeURIComponent(filename)}\n` +
              `  License: ${info.license}  |  Author: ${info.artist}` +
              (info.restrictions ? `  |  Commons note: ${info.restrictions}` : '') + `\n`
            );
            console.log('OK(commons-search)  ' + name);
            resolved = true;
            break;
          }
        }
        await sleep(300);
      }
    }

    if (!resolved) {
      stillSkipped.push(name);
      console.log('SKIP  ' + name);
    }
    await sleep(400);
  }

  log.ok = [...new Set(log.ok.concat(newlyOk))];
  log.skipped = [...new Set(allNames.filter(n => !log.ok.includes(n)))];
  fs.writeFileSync(path.join(__dirname, 'fetch_log.json'), JSON.stringify(log, null, 2));

  if (creditsAppend.length) {
    const creditsPath = path.join(IMG_DIR, 'CREDITS.txt');
    const existing = fs.existsSync(creditsPath) ? fs.readFileSync(creditsPath, 'utf8') : '';
    fs.writeFileSync(creditsPath, existing + '\n' + creditsAppend.join('\n'));
  }

  console.log(`\nDONE. ${newlyOk.length} new real photos added. Total real photos: ${log.ok.length}. Still on generated avatar: ${log.skipped.length}.`);
}

main();
