/* Builds the "From Our Kitchen" blog.
 *
 * Reads    _blog/posts/*.md    (written in the blog editor; title, photo, text, optional video)
 *          _blog/media/*       (photos uploaded in the editor)
 * Writes   blog/               one page per published post, the blog index, resized photos, styles
 *          index.html          the "From Our Kitchen" cards (BLOG markers) and the "Stories" menu links (BLOG-NAV, BLOG-SHEET)
 *          sitemap.xml         the blog entries
 *
 * Run by .github/workflows/build-blog.yml whenever a post is saved. Safe to run again at any time:
 * the output only depends on what is in _blog/.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import YAML from 'yaml';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSTS_DIR = path.join(ROOT, '_blog', 'posts');
const MEDIA_DIR = path.join(ROOT, '_blog', 'media');
const OUT = path.join(ROOT, 'blog');
const SITE = 'https://' + fs.readFileSync(path.join(ROOT, 'CNAME'), 'utf8').trim();
const BRAND = 'TSK – The Spice Kitchen, Kokapet';
const ORDER_URL = 'https://ownly.food/app/brand/BR443647';
const PHONE = '+91 99490 51777';
const HOME_CARDS = 3;

const warn = (msg) => console.log(`::warning::${msg}`);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sha = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
const slugify = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;

/* ───────────── reading posts ───────────── */
function readPosts() {
  if (!fs.existsSync(POSTS_DIR)) return [];
  const posts = [];
  for (const file of fs.readdirSync(POSTS_DIR).filter((f) => f.toLowerCase().endsWith('.md')).sort()) {
    const raw = fs.readFileSync(path.join(POSTS_DIR, file), 'utf8').replace(/^\uFEFF/, '');
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!m) { warn(`${file}: no title/details block at the top, so the post was skipped.`); continue; }
    let data;
    try { data = YAML.parse(m[1]) || {}; } catch (e) { warn(`${file}: could not read the post details (${e.message.split('\n')[0]}), so the post was skipped.`); continue; }
    if (!(data.published === true || String(data.published).toLowerCase() === 'true')) continue;

    const slug = slugify(path.basename(file, path.extname(file)));
    const title = String(data.title ?? '').trim();
    const dm = String(data.date instanceof Date ? data.date.toISOString() : data.date ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    const cover = String(data.cover ?? '').trim();
    const body = m[2].trim();
    const problems = [];
    if (!slug) problems.push('the file name has no usable letters or numbers');
    if (!title) problems.push('it has no title');
    if (!dm) problems.push('it has no date');
    if (!cover) problems.push('it has no cover photo');
    if (!body) problems.push('it has no text');
    if (problems.length) { warn(`${file}: skipped because ${problems.join(', ')}.`); continue; }

    const plain = body.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[#>*_`~|-]/g, ' ').replace(/\s+/g, ' ').trim();
    let description = String(data.description ?? '').replace(/\s+/g, ' ').trim();
    if (!description) { description = plain.slice(0, 155).replace(/\s+\S*$/, '') + '…'; warn(`${file}: no short description, so one was made from the first lines of the post.`); }

    posts.push({
      file, slug, title, description, body,
      updated: data.updated || undefined,
      date: `${dm[1]}-${dm[2]}-${dm[3]}`,
      cover, coverAlt: String(data.cover_alt ?? '').trim() || title,
      video: String(data.video ?? '').trim(),
      minutes: Math.max(1, Math.round(plain.split(' ').length / 200)),
    });
  }
  posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.title.localeCompare(b.title)));
  return posts;
}

const niceDate = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};

/* ───────────── photos ───────────── */
const imgCache = new Map();
function findMedia(src) {
  if (!src || /^(https?:)?\/\//i.test(src)) return null;
  let p;
  try { p = decodeURIComponent(src.split('#')[0].split('?')[0]); } catch { p = src; }
  p = p.replace(/^\/+/, '').replace(/^(_?blog\/)?media\//, '');
  for (const rel of [p, path.basename(p)]) {
    const f = path.resolve(MEDIA_DIR, rel);
    if (f.startsWith(MEDIA_DIR + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  return null;
}

/* Resizes a photo into a few web-sized versions so pages load fast on phones. */
async function processImage(src) {
  const file = findMedia(src);
  if (!file) return null;
  if (imgCache.has(file)) return imgCache.get(file);
  const buf = fs.readFileSync(file);
  const hash = sha(buf).slice(0, 8);
  const base = slugify(path.basename(file, path.extname(file))) || 'photo';
  let result;
  if (path.extname(file).toLowerCase() === '.gif') {
    const name = `${base}-${hash}.gif`;
    fs.mkdirSync(path.join(OUT, 'img'), { recursive: true });
    fs.writeFileSync(path.join(OUT, 'img', name), buf);
    const meta = await sharp(buf).metadata();
    result = { src: `/blog/img/${name}`, srcset: '', width: meta.width, height: meta.pageHeight || meta.height, ogFile: null };
  } else {
    const { data, info } = await sharp(buf, { failOn: 'none' }).rotate().toBuffer({ resolveWithObject: true });
    let widths = [480, 800, 1200, 1600].filter((w) => w <= info.width);
    if (!widths.length) widths = [info.width];
    const variants = [];
    fs.mkdirSync(path.join(OUT, 'img'), { recursive: true });
    for (const w of widths) {
      const out = await sharp(data).resize({ width: w }).webp({ quality: 78 }).toBuffer({ resolveWithObject: true });
      const name = `${base}-${hash}-${w}.webp`;
      fs.writeFileSync(path.join(OUT, 'img', name), out.data);
      variants.push({ w: out.info.width, h: out.info.height, url: `/blog/img/${name}` });
    }
    const main = [...variants].reverse().find((v) => v.w <= 1200) || variants[0];
    const ogName = `${base}-${hash}-share.jpg`;
    await sharp(data).resize(1200, 630, { fit: 'cover', position: 'attention' }).jpeg({ quality: 82 }).toFile(path.join(OUT, 'img', ogName));
    result = { src: main.url, srcset: variants.map((v) => `${v.url} ${v.w}w`).join(', '), width: main.w, height: main.h, ogFile: `/blog/img/${ogName}` };
  }
  imgCache.set(file, result);
  return result;
}

const imgTag = (info, alt, sizes, extra = '') =>
  `<img src="${info.src}"${info.srcset ? ` srcset="${info.srcset}" sizes="${sizes}"` : ''} width="${info.width}" height="${info.height}" alt="${esc(alt)}" ${extra}>`;

/* ───────────── videos ───────────── */
function parseVideo(url) {
  let m;
  if ((m = url.match(/(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/))) return { kind: 'youtube', id: m[1] };
  if ((m = url.match(/instagram\.com\/(reel|p|tv)\/([A-Za-z0-9_-]+)/))) return { kind: 'instagram', type: m[1], id: m[2] };
  return null;
}
function videoHtml(v) {
  const youtube = v.kind === 'youtube';
  const href = youtube ? `https://www.youtube.com/watch?v=${v.id}` : `https://www.instagram.com/${v.type}/${v.id}/`;
  return `<figure class="bl-video bl-video--${v.kind}" data-kind="${v.kind}" data-id="${esc(v.id)}" data-type="${esc(v.type || '')}">` +
    `<a class="bl-video__btn" href="${href}" target="_blank" rel="noopener"><span class="bl-video__play" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></span>` +
    `<span class="bl-video__label">Watch the video<small>Plays from ${youtube ? 'YouTube' : 'Instagram'}</small></span></a></figure>`;
}

const REVIEW_SCRIPT = `<script>
(() => {
  const section = document.getElementById('tsk-catering-reviews');
  if (!section) return;
  const track = section.querySelector('.review-track');
  const cards = [...track.children];
  const prev = section.querySelector('.review-prev');
  const next = section.querySelector('.review-next');
  const status = section.querySelector('.review-status');
  let index = 0;
  const perView = () => innerWidth <= 560 ? 1 : innerWidth <= 800 ? 2 : 3;
  function render() {
    const count = perView(), max = Math.max(0, cards.length - count);
    const gap = parseFloat(getComputedStyle(track).gap) || 0;
    index = Math.min(index, max);
    track.style.transform = 'translateX(-' + (index * (cards[0].getBoundingClientRect().width + gap)) + 'px)';
    status.textContent = (index + 1) + '–' + Math.min(index + count, cards.length) + ' of ' + cards.length;
    prev.disabled = index === 0; next.disabled = index >= max;
  }
  prev.addEventListener('click', () => { index = Math.max(0, index - perView()); render(); });
  next.addEventListener('click', () => { index = Math.min(cards.length - perView(), index + perView()); render(); });
  window.addEventListener('resize', render); render();
})();
</script>`;


const VIDEO_SCRIPT = `<script>
document.addEventListener('click', function (e) {
  var a = e.target.closest && e.target.closest('.bl-video__btn');
  if (!a) return;
  var f = a.parentNode, id = f.getAttribute('data-id'), yt = f.getAttribute('data-kind') === 'youtube';
  var i = document.createElement('iframe');
  i.src = yt ? 'https://www.youtube-nocookie.com/embed/' + id + '?autoplay=1&rel=0' : 'https://www.instagram.com/' + (f.getAttribute('data-type') || 'reel') + '/' + id + '/embed';
  i.title = 'Video';
  i.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  i.allowFullscreen = true;
  i.referrerPolicy = 'strict-origin-when-cross-origin';
  f.textContent = '';
  f.appendChild(i);
  e.preventDefault();
});
</script>`;

/* ───────────── post text (markdown → HTML) ───────────── */
function cleanHtml(s) {
  return s.replace(/<\/?(script|style|iframe|object|embed|form|link|meta)\b[^>]*>/gi, '').replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

async function renderBody(body) {
  const flags = { video: false };
  const images = new Map();
  const md = new Marked({ gfm: true });
  md.use({
    renderer: {
      heading({ tokens, depth }) { const n = depth <= 2 ? 2 : Math.min(depth, 4); return `<h${n}>${this.parser.parseInline(tokens)}</h${n}>\n`; },
      paragraph({ tokens }) {
        if (tokens.length === 1 && tokens[0].type === 'link') {
          const v = parseVideo(tokens[0].href);
          if (v) { flags.video = true; return videoHtml(v) + '\n'; }
        }
        if (tokens.length === 1 && tokens[0].type === 'image') return this.parser.parseInline(tokens) + '\n';
        return `<p>${this.parser.parseInline(tokens)}</p>\n`;
      },
      link({ href, title, tokens }) {
        const safe = /^\s*javascript:/i.test(href) ? '#' : href;
        const external = /^https?:\/\//i.test(safe) && !safe.includes(SITE.replace('https://', ''));
        return `<a href="${esc(safe)}"${title ? ` title="${esc(title)}"` : ''}${external ? ' target="_blank" rel="noopener"' : ''}>${this.parser.parseInline(tokens)}</a>`;
      },
      image({ href, title, text }) {
        const info = images.get(href);
        const cap = title ? `<figcaption>${esc(title)}</figcaption>` : '';
        if (!info) return `<figure><img src="${esc(href)}" alt="${esc(text)}" loading="lazy" decoding="async">${cap}</figure>`;
        return `<figure>${imgTag(info, text, '(max-width: 760px) 100vw, 720px', 'loading="lazy" decoding="async"')}${cap}</figure>`;
      },
      html({ text }) { return cleanHtml(text); },
    },
  });
  const tokens = md.lexer(body);
  const pending = [];
  md.walkTokens(tokens, (t) => { if (t.type === 'image') pending.push(t.href); });
  for (const href of new Set(pending)) {
    const info = await processImage(href);
    if (info) images.set(href, info); else if (!/^https?:/i.test(href)) warn(`A photo in a post could not be found: ${href}`);
  }
  const html = md.parser(tokens).replace(/<table>/g, '<div class="bl-table"><table>').replace(/<\/table>/g, '</table></div>');
  return { html, hasVideo: flags.video };
}

/* ───────────── page pieces ───────────── */
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const iconLinks = [/<link rel="icon"[^>]*>/, /<link rel="apple-touch-icon"[^>]*>/].map((re) => (indexHtml.match(re) || [''])[0]).join('\n');
const cssVersion = sha(fs.readFileSync(path.join(import.meta.dirname, 'blog.css'))).slice(0, 8);

const head = ({ title, description, canonical, image, type = 'website', extra = '' }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="index, follow, max-image-preview:large">
<meta name="theme-color" content="#240A07">
<link rel="canonical" href="${canonical}">
${iconLinks}
<meta property="og:type" content="${type}">
<meta property="og:site_name" content="${esc(BRAND)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${canonical}">
${image ? `<meta property="og:image" content="${SITE}${image}">\n<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n<meta name="twitter:card" content="summary_large_image">\n<meta name="twitter:image" content="${SITE}${image}">` : ''}
${(canonical.endsWith('/blog/corporate-lunch-catering-hyderabad/') || canonical.endsWith('/blog/private-dining-kokapet/')) ? `<style>@font-face{font-family:"Rozha One";font-weight:400;font-display:swap;src:url(/assets/catering/rozha-one.woff2) format("woff2")}@font-face{font-family:"Hind Guntur";font-weight:400;font-display:swap;src:url(/assets/catering/hind-guntur-400.woff2) format("woff2")}@font-face{font-family:"Hind Guntur";font-weight:500;font-display:swap;src:url(/assets/catering/hind-guntur-500.woff2) format("woff2")}@font-face{font-family:"Hind Guntur";font-weight:600;font-display:swap;src:url(/assets/catering/hind-guntur-600.woff2) format("woff2")}</style>` : `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hind+Guntur:wght@400;500;600;700&family=Rozha+One&display=swap">`}
<link rel="stylesheet" href="/blog/blog.css?v=${cssVersion}">
${extra}
</head>
<body class="bl-page">
<a class="bl-skip" href="#main">Skip to the story</a>
<header class="bl-top">
  <div class="bl-top__in">
    <a class="bl-brand" href="/" aria-label="${esc(BRAND)}, home">
      <img src="/tsk-original-logo.webp" width="42" height="42" alt="TSK logo">
      <span><b>The Spice Kitchen</b><small>Kokapet, Hyderabad</small></span>
    </a>
    <nav aria-label="Main">
      <a class="bl-link" href="/">Website</a>
      <a class="bl-link" href="/menu/">Menu</a>
      <a class="bl-link" href="/blog/">Stories</a>
      <a class="bl-btn" href="${ORDER_URL}" target="_blank" rel="noopener" aria-label="Order on Ownly">Order<span class="bl-opt"> on Ownly</span></a>
    </nav>
  </div>
</header>
`;

const foot = (withVideo) => `<footer class="bl-foot">
  <div class="bl-foot__in">
    <div>
      <h2>TSK – The Spice Kitchen</h2>
      <p>Ground Floor, Shop No. 9 &amp; 10, Raichandani Business Bay, Gandipet Main Road, Kokapet, Hyderabad, Telangana 500075</p>
    </div>
    <div>
      <h2>Visit</h2>
      <p>Open every day, 11 AM – 11 PM</p>
      <p>Call <a href="tel:+919949051777">${PHONE}</a></p>
      <p>WhatsApp <a href="https://wa.me/919398693051" target="_blank" rel="noopener">+91 93986 93051</a></p>
    </div>
    <div>
      <h2>Explore</h2>
      <ul>
        <li><a href="/">Home</a></li>
        <li><a href="/menu/">Full menu</a></li>
        <li><a href="/#reserve">Reserve a table</a></li>
        <li><a href="/blog/">From Our Kitchen</a></li>
      </ul>
    </div>
  </div>
  <div class="bl-foot__legal">
    <span>© ${new Date().getFullYear()} ${esc(BRAND)}</span>
    <span>FSSAI Lic. No. 13625010001231</span>
    <span><a href="/ai-knowledge/">Restaurant &amp; catering information</a> &middot; <a href="/privacy.html">Privacy Policy</a></span>
  </div>
</footer>
${withVideo ? VIDEO_SCRIPT : ''}
<script src="/analytics.js" defer></script>
</body>
</html>
`;

const card = (p, headingLevel = 3) => `<li class="bl-card">
  <img class="bl-card__img" src="${p.cardImg.src}"${p.cardImg.srcset ? ` srcset="${p.cardImg.srcset}" sizes="(max-width: 720px) 82vw, (max-width: 1100px) 45vw, 340px"` : ''} width="${p.cardImg.width}" height="${p.cardImg.height}" alt="" loading="lazy" decoding="async">
  <div class="bl-card__body">
    <span class="bl-card__meta"><time datetime="${p.date}">${niceDate(p.date)}</time> · ${p.minutes} min read</span>
    <h${headingLevel}><a href="/blog/${p.slug}/">${esc(p.title)}</a></h${headingLevel}>
    <p>${esc(p.description)}</p>
    <span class="bl-card__more" aria-hidden="true">Read the story →</span>
  </div>
</li>`;

function privateDiningPage(p) {
  const customFile = ext => fs.readFileSync(path.join(ROOT, '_blog', 'custom', 'private-dining.' + ext), 'utf8');
  const graph = JSON.parse(customFile('json'));
  Object.assign(graph['@graph'][0], {image: SITE + p.coverImg.src, headline:p.title, description:p.description, datePublished:p.date});
  const extra = `<meta name="author" content="Team TSK">
<style>${customFile('css')}</style>
<script type="application/ld+json">${JSON.stringify(graph)}</script>`;
  const start = head({title:p.title + ' | TSK', description:p.description, canonical:SITE+'/blog/'+p.slug+'/', image:p.og, type:'article', extra});
  const sizes = '(max-width:780px) 95vw, (max-width:1160px) 46vw, 530px';
  const main = p.body
    .replace('<!-- ROOM -->', imgTag(p.coverImg, p.coverAlt, sizes, 'fetchpriority="high" decoding="async"'))
    .replace('<!-- PLATTER -->', imgTag(p.platter, 'TSK’s platter of golden chicken lollipops with dipping sauce and sliced onions', sizes, 'loading="eager" decoding="async"'));
  return start.replace(/<a class="bl-btn" href="[^"]+"[^>]*>Order.*?<\/a>/, '<a class="bl-btn" href="tel:+919949051777">Call us</a>') + main + foot(false);
}

const guideLinks = {
  "family-lunch-dinner-kokapet": [
    [
      "Request a table",
      "/#reserve"
    ],
    [
      "Call for 10+ guests",
      "tel:+919949051777"
    ]
  ],
  "catering-in-kokapet": [
    [
      "Get a WhatsApp quote",
      "https://wa.me/919398693051?text=Hi%20TSK%20Kokapet%2C%20I%27d%20like%20a%20catering%20quote.%0AEvent%20date%20and%20serving%20time%3A%0ANumber%20of%20guests%3A%0ADelivery%20area%3A%0AOccasion%3A%0AVeg%2Fnon-veg%20preferences%3A%0APreferred%20dishes%3A%0ADelivery%2Fsetup%2Fequipment%2Fstaff%20requirements%3A"
    ],
    [
      "Call for catering",
      "tel:+919949051777"
    ]
  ],
  "seven-signature-plates-and-where-they-come-from": [
    [
      "View menu",
      "/menu/"
    ],
    [
      "Request a table",
      "/#reserve"
    ]
  ],
  "vegetarian-telugu-food-kokapet": [
    [
      "See rice combo",
      "/menu/#bagara-rice-with-tomato-fry-gutti-vankaya"
    ],
    [
      "Request a table",
      "/#reserve"
    ]
  ],
  "chicken-biryani-kokapet-dum-boneless": [
    [
      "Compare biryanis",
      "/menu/#biryanis"
    ],
    [
      "Request a table",
      "/#reserve"
    ]
  ],
  "chicken-starters-kokapet": [
    [
      "Compare starters",
      "/menu/#indo-chinese-starters"
    ],
    [
      "Request a table",
      "/#reserve"
    ]
  ],
  "ragi-sangati-natukodi-pulusu-kokapet": [
    [
      "See combo price",
      "/menu/#ragi-sangati-with-naatukodi-pulusu"
    ],
    [
      "Call TSK",
      "tel:+919949051777"
    ]
  ]
};
function guideActions(slug) {
  const links = guideLinks[slug];
  if (!links) return '';
  return `<nav aria-label="Plan your meal" style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin:18px 0 0">${links.map(([label, href], i) =>
    `<a style="display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:0 16px;border:1px solid #603123;border-radius:24px;font:600 15px/1.3 sans-serif;text-decoration:none;background:${i ? '#fff9ee' : '#603123'};color:${i ? '#603123' : '#fff9ee'}" href="${esc(href)}">${esc(label)}</a>`
  ).join('')}</nav>`;
}

function postPage(p, others) {
  if (p.slug === 'farmhouse-catering-hyderabad') return p.body;
  if (p.slug === 'private-dining-kokapet') return privateDiningPage(p);
  const familyGuide = p.slug === 'family-lunch-dinner-kokapet' && p.html.includes('class="family-guide"');
  const editorialStyles = "<style>.opinions{background:#fff9ee;border:1px solid #dcc8a6;border-radius:16px;padding:clamp(16px,4vw,32px);margin:32px 0} .guide h2,.opinions h2{margin:0 0 12px}.guide a{display:block;padding:7px 0;text-decoration:none;color:#622512}.guide a span{display:inline-grid;place-items:center;border:1px solid #b58c51;border-radius:50%;width:26px;height:26px;font-size:14px;margin-right:12px} h2{scroll-margin-top:95px}.opinions{text-align:center}.stars{letter-spacing:3px;color:#b47916}.opinions blockquote{font:italic 20px/1.6 Georgia;margin:20px 0}.opinions small{display:block}.opinions button{border:1px solid #bf9b68;border-radius:50%;width:38px;height:38px;background:transparent;color:#611909;font-size:24px;cursor:pointer;margin:14px 8px 0} .bl-prose hr{border:none;border-top:1px solid #bea477;margin:48px 0 28px} .more{max-width:1130px;margin:55px auto;padding:0 20px}.more h2{font: bold 34px Georgia;color:#54180c}.stories{display:grid;grid-template-columns:repeat(3,1fr);gap:26px}.stories a{color:#42190f;text-decoration:none}.stories img{width:100%;aspect-ratio:1.65;object-fit:cover;border-radius:12px;display:block;margin-bottom:16px}.stories small{letter-spacing:1px;font-size:12px}.stories h3{font:bold 23px/1.2 Georgia;margin:10px 0}.stories p{line-height:1.5}.stories b{color:#842e12}.stories a:hover h3{text-decoration:underline} @media(max-width:720px){.stories{grid-template-columns:1fr}.guide a{font-size:16px}.bl-prose{overflow-wrap:anywhere}} .article-toc{padding:20px 24px;border:1px solid var(--bl-line);border-radius:12px;background:#f3e8d6;margin:30px 0} .bl-prose .article-toc h2{font:600 18px/1.3 var(--bl-text);margin:0 0 12px} .bl-prose .article-toc ul{margin:0;padding-left:19px;columns:2;column-gap:32px} .bl-prose .article-toc li{break-inside:avoid;margin:0;padding:0;line-height:1.5;font-size:16px} .article-toc li::marker{color:var(--bl-kumkum)} .bl-prose .article-toc a{display:inline-block;padding:6px 0;color:var(--bl-kumkum);text-decoration:none;background:none;border:none} .bl-prose .article-toc a:hover,.bl-prose .article-toc a:focus-visible{text-decoration:underline} @media(max-width:760px){.bl-prose .article-toc ul{columns:1}.article-toc{padding:20px}.bl-prose .article-toc a{padding:9px 0}} :root{--bl-display:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;--bl-text:'Segoe UI',system-ui,sans-serif;--wine:#591e17;--hair:#dac7ac} body.bl-page{background:#fcf8ef;color:#37251e} .bl-head{text-align:center;padding:24px 0 12px}.bl-head .bl-meta{font:13px var(--bl-text);letter-spacing:.04em;text-transform:none;color:#79604e} .eyebrow{font:600 11px var(--bl-text);text-transform:uppercase;letter-spacing:.21em;color:#86592c;margin:22px auto 15px} .bl-head h1{font:400 clamp(35px,5vw,62px)/1.09 var(--bl-display);letter-spacing:-.038em;color:var(--wine);margin:0 auto 22px} .bl-head h1 em{display:block;font-weight:400;font-size:.88em;color:#80502d} .bl-head .bl-lede{font:400 clamp(17px,2vw,20px)/1.62 var(--bl-text);margin:0 auto;max-width:58ch;color:#5e473d} .bl-prose{font:400 clamp(16px,1.4vw,18px)/1.78 var(--bl-text);color:#402e26} .bl-prose h2,.more h2{font:400 clamp(28px,3.3vw,38px)/1.2 var(--bl-display);letter-spacing:-.025em;color:var(--wine);margin:44px 0 16px;text-wrap:balance} .bl-prose p a:not(.bl-btn){text-underline-offset:4px;text-decoration-color:#b68b56} .bl-prose .quick{border-block:1px solid #b38c58;padding:22px 0 12px;margin:30px 0 0} .quick h2,.opinions h2,.cta h2{margin:0 0 14px}.quick dl{display:grid;grid-template-columns:28% 1fr;margin:0} .quick dt,.quick dd{border-top:1px solid #e7dac6;margin:0;padding:13px 0;font-size:16px;line-height:1.6} .quick dt{font:italic 19px/1.45 var(--bl-display);color:#773d26;padding-right:12px} .bl-prose aside,.bl-prose .cta,.opinions{background:#f6eedf;border:1px solid var(--hair);border-radius:10px;padding:clamp(18px,4vw,32px);margin:28px 0} .bl-prose aside p:last-child,.cta p:last-child{margin-bottom:0}.bl-prose aside p:first-child{margin-top:0} .bl-prose .article-toc h2{font:600 19px/1.3 var(--bl-display);margin:0 0 12px} .opinions blockquote{font:italic clamp(19px,2vw,23px)/1.55 var(--bl-display);color:var(--wine)} .bl-prose .faq-card{border-top:1px solid var(--hair);padding:21px 0;margin:0;background:transparent} .bl-prose .faq-card h3,.stories h3{font:600 clamp(20px,2vw,23px)/1.35 var(--bl-display);color:var(--wine);margin:0 0 8px} .faq-card p{margin:0}.stories h3{margin-top:12px}.stories small{color:#785333}.stories img{border-radius:7px} .more{border-top:1px solid var(--hair);padding-bottom:28px} @media(max-width:560px){.quick dl{display:block}.quick dt{padding:13px 0 3px}.quick dd{border:0;padding:0 0 13px}.bl-head{padding-top:8px}.bl-prose .cta-action a{white-space:normal}.bl-head h1 em{margin-top:5px}} .plate{margin:38px 0;border-top:1px solid #dfcfb3;padding-top:4px}.plate h2{margin:8px 0 15px}.plate img{width:100%;height:auto;border-radius:10px;display:block}.cta .action{display:inline-block;background:#591e17;color:#fff8e9;padding:11px 17px;margin:4px 6px 4px 0;border-radius:6px;text-decoration:none}.bl-head h1{font-size:clamp(34px,5vw,59px)}</style>";
  const familyExtra = familyGuide ? editorialStyles + "<style>.bl-prose [id]{scroll-margin-top:90px}.bl-prose .cta h2{margin-top:0}.bl-prose .quick{margin:22px 0}.bl-prose .quick dt:first-child,.bl-prose .quick dd:nth-child(2){border-top:0}.bl-prose .cta-action a{white-space:normal}.bl-prose .cta{padding:26px}.bl-prose .cta-action{margin-bottom:0}</style>" + jsonLd({"@context":"https://schema.org","@graph":[{"@type":"Restaurant","@id":"https://tskthespicekitchenkokapet.in/#restaurant","name":"TSK – The Spice Kitchen, Kokapet","alternateName":"TSK – The Spice Kitchen","telephone":"+919949051777","url":"https://tskthespicekitchenkokapet.in/","hasMenu":"https://tskthespicekitchenkokapet.in/menu/","address":{"@type":"PostalAddress","streetAddress":"Ground Floor, Shop No. 9 & 10, Raichandani Business Bay, Gandipet Main Road, Kokapet","addressLocality":"Hyderabad","addressRegion":"Telangana","postalCode":"500075","addressCountry":"IN"}},{"@type":"FAQPage","mainEntity":[{"@type":"Question","acceptedAnswer":{"@type":"Answer","text":"We're open daily from 11 AM to 11 PM for lunch and dinner. If you're planning a larger gathering, get in touch with us about your preferred arrival time."},"name":"What time are you open for lunch and dinner?"},{"@type":"Question","acceptedAnswer":{"@type":"Answer","text":"Yes. We offer vegetarian dishes such as Gutti Vankaya Kura, Kaju Tomato Curry and Crispy Corn With Chilli Pepper. We also serve non-vegetarian food, so ours is a mixed kitchen."},"name":"Do you have vegetarian options for a family meal?"},{"@type":"Question","acceptedAnswer":{"@type":"Answer","text":"Use the table-request section on our website and send your request on WhatsApp. Table bookings receive 20% off the total bill, with no minimum order. Your booking is confirmed only when we reply."},"name":"How do I reserve a table and get the 20% booking offer?"},{"@type":"Question","acceptedAnswer":{"@type":"Answer","text":"Call us on +91 99490 51777 to discuss a group visit instead of using the online table-request form. Share your date, preferred time and guest count so we can check seating availability."},"name":"How do I arrange a table for 10 or more guests?"},{"@type":"Question","acceptedAnswer":{"@type":"Answer","text":"Yes. You can order from our Kokapet outlet on Swiggy; enter your delivery address to check available dishes and delivery options. For direct delivery to your location, call us on +91 99490 51777 to arrange your order and confirm availability."},"name":"Can I order delivery through Swiggy or directly from you?"},{"@type":"Question","acceptedAnswer":{"@type":"Answer","text":"Tell us whether you prefer mild, medium or spicy food before ordering. We'll discuss the available options for your chosen dishes so you can choose a meal that suits your taste."},"name":"Can I choose the spice level for my meal?"}]}]}) : '';
  const sevenPlates = p.slug === 'seven-signature-plates-and-where-they-come-from' && p.html.includes('class="seven-plates"');
  const officeLunch = p.slug === 'corporate-lunch-catering-hyderabad';
  const custom = officeLunch || sevenPlates || ['catering-in-kokapet', 'family-lunch-dinner-kokapet', 'ragi-sangati-natukodi-pulusu-kokapet', 'vegetarian-telugu-food-kokapet', 'chicken-biryani-kokapet-dum-boneless', 'small-group-catering-hyderabad'].includes(p.slug);
  const url = `${SITE}/blog/${p.slug}/`;
  const ld = [
    {
      '@context': 'https://schema.org', '@type': 'BlogPosting', headline: p.title, description: p.description,
      ...(officeLunch ? {
        inLanguage: 'en-IN', articleSection: 'Office catering',
        about: { '@type': 'Service', '@id': SITE + '/catering/#catering-service',
          name: 'Catering in Hyderabad', url: SITE + '/catering/',
          provider: { '@id': SITE + '/#restaurant', '@type': 'Restaurant', name: BRAND, url: SITE + '/' },
          areaServed: { '@type': 'City', name: 'Hyderabad' } }
      } : {}),
      image: p.og ? [`${SITE}${p.og}`] : undefined, datePublished: p.date, dateModified: p.updated || (p.slug === 'vegetarian-telugu-food-kokapet' ? '2026-12-13' : p.date), mainEntityOfPage: url,
      author: { '@type': 'Organization', name: BRAND },
      publisher: { '@type': 'Organization', name: BRAND, url: `${SITE}/`, logo: { '@type': 'ImageObject', url: `${SITE}/tsk-original-logo.webp` } },
    },
    {
      '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE}/` },
        { '@type': 'ListItem', position: 2, name: 'From Our Kitchen', item: `${SITE}/blog/` },
        { '@type': 'ListItem', position: 3, name: p.title, item: url },
      ],
    },
  ].map(jsonLd).join('\n');
  const share = `https://wa.me/?text=${encodeURIComponent(`${p.title} ${url}`)}`;
  const more = !custom && others.length ? `<section class="bl-more" aria-labelledby="more-title"><div class="bl-wrap"><h2 id="more-title">More from our kitchen</h2><ul class="bl-cards">${others.map((o) => card(o)).join('\n')}</ul></div></section>` : '';
  return head({ title: p.slug === 'chicken-starters-kokapet' ? 'Chicken Starters in Kokapet | Majestic vs Dragon Chicken' : officeLunch ? 'Corporate Lunch Catering in Hyderabad | TSK Kokapet' : familyGuide ? 'Family Lunch & Dinner in Kokapet | TSK Menu & Booking' : sevenPlates ? '7 Signature Dishes at TSK Kokapet | What to Order' : p.slug === 'chicken-biryani-kokapet-dum-boneless' ? 'Chicken Biryani in Kokapet | Dum, Fry Piece or Boneless?' : p.slug === 'catering-in-kokapet' ? 'Catering in Kokapet for 8–200+ Guests | TSK Quote Guide' : p.slug === 'vegetarian-telugu-food-kokapet' ? 'Vegetarian Telugu Lunch in Kokapet | TSK Rice & Curries' : p.slug === 'ragi-sangati-natukodi-pulusu-kokapet' ? 'Ragi Sangati with Natukodi Pulusu in Kokapet | TSK' : p.slug === 'small-group-catering-hyderabad' ? 'Small-Group Catering in Hyderabad for 8-50 Guests | TSK' : custom ? 'Family Lunch and Dinner in Kokapet | TSK Meal Guide' : `${p.title} | ${BRAND}`, description: p.description, canonical: url, image: p.og, type: 'article', extra: ld + (officeLunch ? `<style>.office-guide [id]{scroll-margin-top:95px}.office-guide .article-toc,.office-guide .cta{background:#f3e8d6;border:1px solid #d9c6a7;border-radius:12px;padding:22px 24px;margin:30px 0}.office-guide .faq-card{background:#fffaf2;border:1px solid #d9c6a7;border-left:4px solid #a66b34;border-radius:10px;padding:20px 24px;margin:16px 0}.office-guide :is(.article-toc,.cta,.faq-card)>:first-child{margin-top:0}.office-guide :is(.article-toc,.cta,.faq-card)>:last-child{margin-bottom:0}.office-guide table{width:100%;min-width:0;table-layout:fixed}.office-guide table :is(td,th){white-space:normal;overflow-wrap:break-word;padding:12px 10px;vertical-align:top;text-align:left}.office-guide th:first-child{width:20%}.office-guide .actions{display:flex;gap:12px;flex-wrap:wrap}.bl-page .office-guide a.bl-btn{background:#531e13;color:#fff9ef;text-decoration:none;text-align:center}.bl-page .office-guide a.bl-btn:hover{background:#30140f}.bl-cover img{object-position:50% 78%}@media(max-width:600px){.office-guide table :is(td,th){font-size:16px;line-height:1.4;padding:10px 6px}.office-guide th:first-child{width:22%}.office-guide .actions a{width:100%}.office-guide :is(.article-toc,.cta,.faq-card){padding:17px}}</style>` : '') + (p.slug === 'vegetarian-telugu-food-kokapet' ? jsonLd({"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Is TSK a pure vegetarian restaurant?","acceptedAnswer":{"@type":"Answer","text":"No. We serve vegetarian, egg and non-vegetarian dishes in a mixed kitchen. Please discuss any ingredient or preparation requirements with our team before ordering."}},{"@type":"Question","name":"Which vegetarian Telugu dishes are available at TSK?","acceptedAnswer":{"@type":"Answer","text":"Our menu lists Chitti Garelu, Golinchina Mushroom, Gutti Vankaya Kura, Tomato Pappu and Kaju Tomato Curry. It also includes Bagara Rice with Tomato Fry & Gutti Vankaya. Confirm current availability when you order."}},{"@type":"Question","name":"Do you serve vegetarian biryani and pulao?","acceptedAnswer":{"@type":"Answer","text":"Yes. Choose Veg Biryani, Paneer Biryani or Mushroom Biryani. For pulao, try Vankaya Vepudu Pulao or Pachi Mirchi Kaju Paneer Pulao. Browse the biryani and pulao sections to choose your dish."}},{"@type":"Question","name":"Can I ask for less spicy vegetarian food?","acceptedAnswer":{"@type":"Answer","text":"Yes. Tell us your preference before ordering so we can discuss suitable dishes and the adjustments available. We will confirm what is possible for your chosen preparation."}},{"@type":"Question","name":"Can you prepare food without onion or garlic?","acceptedAnswer":{"@type":"Answer","text":"Please ask before placing your order. Availability depends on the dish and preparation. Our menu does not establish a separate no-onion, no-garlic menu."}},{"@type":"Question","name":"Are the vegetarian dishes vegan or suitable for food allergies?","acceptedAnswer":{"@type":"Answer","text":"A vegetarian label does not confirm that a dish is vegan or suitable for a particular allergy. Tell us which ingredients you need to avoid so we can discuss your order. We do not promise allergen-free preparation."}},{"@type":"Question","name":"How do I get the 20% dining offer?","acceptedAnswer":{"@type":"Answer","text":"Use our website reservation section and send your table request on WhatsApp. Confirmed table bookings receive 20% off the total bill, with no minimum order. The team must confirm your booking."}},{"@type":"Question","name":"How do I book for 10 or more guests?","acceptedAnswer":{"@type":"Answer","text":"Call +91 99490 51777 to discuss your date, preferred time, guest count and seating needs instead of using the online table-request form."}},{"@type":"Question","name":"Does TSK offer vegetarian catering in Hyderabad?","acceptedAnswer":{"@type":"Answer","text":"Yes. We take catering enquiries for groups of 8 or more people across Hyderabad. Share your date, location, guest count and vegetarian preferences. Our team will confirm the available dishes, quantities and quote. Read our Hyderabad event catering guide or explore small-group catering for 8–50 guests."}}]}) : '') + familyExtra + (sevenPlates ? editorialStyles + jsonLd({"@context":"https://schema.org","@graph":[{"@type":"Restaurant","@id":"https://tskthespicekitchenkokapet.in/#restaurant","name":"TSK – The Spice Kitchen, Kokapet","alternateName":"TSK – The Spice Kitchen","telephone":"+919949051777","url":"https://tskthespicekitchenkokapet.in/","hasMenu":"https://tskthespicekitchenkokapet.in/menu/","address":{"@type":"PostalAddress","streetAddress":"Ground Floor, Shop No. 9 & 10, Raichandani Business Bay, Gandipet Main Road, Kokapet","addressLocality":"Hyderabad","addressRegion":"Telangana","postalCode":"500075","addressCountry":"IN"}},{"@type":"ItemList","@id":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plates","itemListElement":[{"@type":"ListItem","name":"Chicken Dum Biryani","position":1,"url":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plate0"},{"@type":"ListItem","name":"Kodi Chips","position":2,"url":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plate1"},{"@type":"ListItem","name":"Ragi Sangati with Naatukodi Pulusu","position":3,"url":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plate2"},{"@type":"ListItem","name":"Karimnagar Fried Wings","position":4,"url":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plate3"},{"@type":"ListItem","name":"Golinchina Mushroom","position":5,"url":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plate4"},{"@type":"ListItem","name":"Paneer Kurkure","position":6,"url":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plate5"},{"@type":"ListItem","name":"Apricot Delight","position":7,"url":"https://tskthespicekitchenkokapet.in/blog/seven-signature-plates-and-where-they-come-from/#plate6"}]}]}) : '') + (p.slug === 'catering-in-kokapet' ? "<style>.opinions{background:#fff9ee;border:1px solid #dcc8a6;border-radius:16px;padding:clamp(16px,4vw,32px);margin:32px 0} .guide h2,.opinions h2{margin:0 0 12px}.guide a{display:block;padding:7px 0;text-decoration:none;color:#622512}.guide a span{display:inline-grid;place-items:center;border:1px solid #b58c51;border-radius:50%;width:26px;height:26px;font-size:14px;margin-right:12px} h2{scroll-margin-top:95px}.opinions{text-align:center}.stars{letter-spacing:3px;color:#b47916}.opinions blockquote{font:italic 20px/1.6 Georgia;margin:20px 0}.opinions small{display:block}.opinions button{border:1px solid #bf9b68;border-radius:50%;width:38px;height:38px;background:transparent;color:#611909;font-size:24px;cursor:pointer;margin:14px 8px 0} .bl-prose hr{border:none;border-top:1px solid #bea477;margin:48px 0 28px} .more{max-width:1130px;margin:55px auto;padding:0 20px}.more h2{font: bold 34px Georgia;color:#54180c}.stories{display:grid;grid-template-columns:repeat(3,1fr);gap:26px}.stories a{color:#42190f;text-decoration:none}.stories img{width:100%;aspect-ratio:1.65;object-fit:cover;border-radius:12px;display:block;margin-bottom:16px}.stories small{letter-spacing:1px;font-size:12px}.stories h3{font:bold 23px/1.2 Georgia;margin:10px 0}.stories p{line-height:1.5}.stories b{color:#842e12}.stories a:hover h3{text-decoration:underline} @media(max-width:720px){.stories{grid-template-columns:1fr}.guide a{font-size:16px}.bl-prose{overflow-wrap:anywhere}} .article-toc{padding:20px 24px;border:1px solid var(--bl-line);border-radius:12px;background:#f3e8d6;margin:30px 0} .bl-prose .article-toc h2{font:600 18px/1.3 var(--bl-text);margin:0 0 12px} .bl-prose .article-toc ul{margin:0;padding-left:19px;columns:2;column-gap:32px} .bl-prose .article-toc li{break-inside:avoid;margin:0;padding:0;line-height:1.5;font-size:16px} .article-toc li::marker{color:var(--bl-kumkum)} .bl-prose .article-toc a{display:inline-block;padding:6px 0;color:var(--bl-kumkum);text-decoration:none;background:none;border:none} .bl-prose .article-toc a:hover,.bl-prose .article-toc a:focus-visible{text-decoration:underline} @media(max-width:760px){.bl-prose .article-toc ul{columns:1}.article-toc{padding:20px}.bl-prose .article-toc a{padding:9px 0}} :root{--bl-display:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;--bl-text:'Segoe UI',system-ui,sans-serif;--wine:#591e17;--hair:#dac7ac} body.bl-page{background:#fcf8ef;color:#37251e} .bl-head{text-align:center;padding:24px 0 12px}.bl-head .bl-meta{font:13px var(--bl-text);letter-spacing:.04em;text-transform:none;color:#79604e} .eyebrow{font:600 11px var(--bl-text);text-transform:uppercase;letter-spacing:.21em;color:#86592c;margin:22px auto 15px} .bl-head h1{font:400 clamp(35px,5vw,62px)/1.09 var(--bl-display);letter-spacing:-.038em;color:var(--wine);margin:0 auto 22px} .bl-head h1 em{display:block;font-weight:400;font-size:.88em;color:#80502d} .bl-head .bl-lede{font:400 clamp(17px,2vw,20px)/1.62 var(--bl-text);margin:0 auto;max-width:58ch;color:#5e473d} .bl-prose{font:400 clamp(16px,1.4vw,18px)/1.78 var(--bl-text);color:#402e26} .bl-prose h2,.more h2{font:400 clamp(28px,3.3vw,38px)/1.2 var(--bl-display);letter-spacing:-.025em;color:var(--wine);margin:44px 0 16px;text-wrap:balance} .bl-prose p a:not(.bl-btn){text-underline-offset:4px;text-decoration-color:#b68b56} .bl-prose .quick{border-block:1px solid #b38c58;padding:22px 0 12px;margin:30px 0 0} .quick h2,.opinions h2,.cta h2{margin:0 0 14px}.quick dl{display:grid;grid-template-columns:28% 1fr;margin:0} .quick dt,.quick dd{border-top:1px solid #e7dac6;margin:0;padding:13px 0;font-size:16px;line-height:1.6} .quick dt{font:italic 19px/1.45 var(--bl-display);color:#773d26;padding-right:12px} .bl-prose aside,.bl-prose .cta,.opinions{background:#f6eedf;border:1px solid var(--hair);border-radius:10px;padding:clamp(18px,4vw,32px);margin:28px 0} .bl-prose aside p:last-child,.cta p:last-child{margin-bottom:0}.bl-prose aside p:first-child{margin-top:0} .bl-prose .article-toc h2{font:600 19px/1.3 var(--bl-display);margin:0 0 12px} .opinions blockquote{font:italic clamp(19px,2vw,23px)/1.55 var(--bl-display);color:var(--wine)} .bl-prose .faq-card{border-top:1px solid var(--hair);padding:21px 0;margin:0;background:transparent} .bl-prose .faq-card h3,.stories h3{font:600 clamp(20px,2vw,23px)/1.35 var(--bl-display);color:var(--wine);margin:0 0 8px} .faq-card p{margin:0}.stories h3{margin-top:12px}.stories small{color:#785333}.stories img{border-radius:7px} .more{border-top:1px solid var(--hair);padding-bottom:28px} @media(max-width:560px){.quick dl{display:block}.quick dt{padding:13px 0 3px}.quick dd{border:0;padding:0 0 13px}.bl-head{padding-top:8px}.bl-prose .cta-action a{white-space:normal}.bl-head h1 em{margin-top:5px}} </style><script type=\"application/ld+json\">{\"@context\": \"https://schema.org\", \"@graph\": [{\"@type\": \"Restaurant\", \"@id\": \"https://tskthespicekitchenkokapet.in/#restaurant\", \"name\": \"TSK – The Spice Kitchen, Kokapet\", \"alternateName\": \"TSK – The Spice Kitchen\", \"telephone\": \"+919949051777\", \"url\": \"https://tskthespicekitchenkokapet.in/\", \"hasMenu\": \"https://tskthespicekitchenkokapet.in/menu/\", \"address\": {\"@type\": \"PostalAddress\", \"streetAddress\": \"Ground Floor, Shop No. 9 & 10, Raichandani Business Bay, Gandipet Main Road, Kokapet\", \"addressLocality\": \"Hyderabad\", \"addressRegion\": \"Telangana\", \"postalCode\": \"500075\", \"addressCountry\": \"IN\"}}, {\"@type\": \"Service\", \"@id\": \"https://tskthespicekitchenkokapet.in/blog/catering-in-kokapet/#service\", \"name\": \"Catering in Kokapet and across Hyderabad\", \"provider\": {\"@id\": \"https://tskthespicekitchenkokapet.in/#restaurant\"}, \"areaServed\": \"Hyderabad, Telangana, India\"}]}</script>" : '') }) + `
<main id="main">
<article>
  <div class="bl-narrow">
    <nav class="bl-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> / <a href="/blog/">From Our Kitchen</a></nav>
    <header class="bl-head">
      <p class="bl-meta"><time datetime="${p.date}">${niceDate(p.date)}</time> · ${p.minutes} min read</p>
      ${familyGuide ? '<div class="eyebrow">The Spice Kitchen &nbsp; / &nbsp; Kokapet</div><h1>Family lunch and dinner <em>in Kokapet</em></h1>' : sevenPlates ? '<div class="eyebrow">The Spice Kitchen &nbsp; / &nbsp; Kokapet</div><h1>Seven signature plates <em>and the places behind them</em></h1>' : p.slug === 'catering-in-kokapet' ? '<div class="eyebrow">The Spice Kitchen &nbsp; / &nbsp; Kokapet</div><h1>Catering in Kokapet <em>and across Hyderabad</em></h1>' : '<h1>'+esc(p.title)+'</h1>'}
      <p class="bl-lede">${familyGuide ? "One person wants biryani, another wants a vegetarian curry, and the children have their eyes on the naan. Here’s how we’d put the meal together at TSK." : sevenPlates ? "Crisp chicken from Konaseema, a Rayalaseema pairing and a chilled Hyderabad dessert. Here’s how to choose your first meal at TSK in Kokapet." : p.slug === 'catering-in-kokapet' ? "From a family pooja for eight to a birthday lunch for 200 or more, we’ll help you choose Telugu dishes and plan how much to order." : esc(p.description)}</p>
      ${guideActions(p.slug)}
    </header>
  </div>
  <figure class="bl-cover">${imgTag(p.coverImg, p.coverAlt, '(max-width: 1012px) 100vw, 980px', 'fetchpriority="high" decoding="async"')}</figure>
  <div class="bl-narrow">
    <div class="bl-prose">
${p.html}${p.slug === 'catering-in-kokapet' ? "<script>(()=>{const root=document.querySelector('.opinions');if(!root)return;let i=0;const guests=root.querySelectorAll('.guest');root.querySelectorAll('button').forEach((btn,n)=>btn.addEventListener('click',()=>{i=(i+(n?1:-1)+guests.length)%guests.length;guests.forEach((g,j)=>g.hidden=i!==j);root.querySelector('#count').textContent=(i+1)+' / '+guests.length}))})();</script>" : ''}
${p.videoHtml}
    </div>
${custom ? '' : `    <aside class="bl-cta" aria-labelledby="cta-title">
      <h2 id="cta-title">Taste it at TSK</h2>
      <p>Open every day, 11 AM to 11 PM on Gandipet Main Road, Kokapet.</p>
      <div class="bl-cta__acts">
        <a class="bl-btn bl-btn--gold" href="${ORDER_URL}" target="_blank" rel="noopener">Order on Ownly</a>
        <a class="bl-btn bl-btn--line" href="/#reserve">Reserve a table</a>
        <a class="bl-btn bl-btn--line" href="tel:+919949051777">Call ${PHONE}</a>
      </div>
    </aside>`}
    <p class="bl-share">Enjoyed this? <a href="${share}" target="_blank" rel="noopener">Share it on WhatsApp</a></p>
  </div>
</article>${p.html.includes('id="tsk-catering-reviews"') ? REVIEW_SCRIPT : ''}

${more}
</main>
` + foot(p.hasVideo);
}

function blogIndexPage(posts) {
  const url = `${SITE}/blog/`;
  const desc = 'Stories behind our dishes, and notes from the kitchen at TSK – The Spice Kitchen, Kokapet.';
  const ld = jsonLd({ '@context': 'https://schema.org', '@type': 'CollectionPage', name: `From Our Kitchen | ${BRAND}`, description: desc, url });
  return head({ title: `From Our Kitchen | ${BRAND}`, description: desc, canonical: url, image: posts[0].og, extra: ld }) + `
<main id="main">
  <div class="bl-wrap">
    <nav class="bl-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> / From Our Kitchen</nav>
    <header class="bl-index-head">
      <h1>From Our Kitchen</h1>
      <p>${esc(desc)}</p>
    </header>
    <section class="bl-index-list" aria-label="All stories"><ul class="bl-cards">
${posts.map((p) => card(p, 2)).join('\n')}
    </ul></section>
  </div>
</main>
` + foot(false);
}

function homeBlock(posts) {
  if (!posts.length) return '';
  const shown = posts.slice(0, HOME_CARDS);
  return `<!-- Generated by _tools/build-blog.mjs from _blog/posts. Don't edit by hand: changes are replaced the next time a post is saved. -->
<section class="bl-home" id="stories" aria-labelledby="stories-title">
  <link rel="stylesheet" href="/blog/blog.css?v=${cssVersion}">
  <div class="wrap">
    <div class="bl-home__in">
      <div class="bl-home__head">
        <div>
          <h2 id="stories-title">From Our Kitchen</h2>
          <p>Stories behind our dishes, and notes from the kitchen.</p>
        </div>
        <a class="bl-home__all" href="/blog/">See all stories →</a>
      </div>
      <ul class="bl-cards">
${shown.map((p) => card(p)).join('\n')}
      </ul>
    </div>
  </div>
</section>`;
}

/* ───────────── sitemap ───────────── */
function updateSitemap(posts) {
  const file = path.join(ROOT, 'sitemap.xml');
  let xml = fs.readFileSync(file, 'utf8');
  xml = xml.replace(/\s*<url>\s*<loc>[^<]*\/blog\/[^<]*<\/loc>[\s\S]*?<\/url>/g, '');
  if (posts.length) {
    const entries = [
      `  <url>\n    <loc>${SITE}/blog/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.7</priority>\n  </url>`,
      ...posts.map((p) => `  <url>\n    <loc>${SITE}/blog/${p.slug}/</loc>\n    <lastmod>${p.updated || p.date}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.6</priority>\n  </url>`),
    ].join('\n');
    xml = xml.replace('</urlset>', `${entries}\n</urlset>`);
  }
  fs.writeFileSync(file, xml);
}

/* ───────────── main ───────────── */
const posts = readPosts();
fs.rmSync(OUT, { recursive: true, force: true });

for (const p of posts) {
  p.coverImg = await processImage(p.cover);
  if (!p.coverImg) { warn(`${p.file}: skipped because its cover photo "${p.cover}" was not found in the photo library.`); p.skip = true; continue; }
  p.cardImg = p.coverImg;
  p.og = p.coverImg.ogFile;
  if (p.slug === 'farmhouse-catering-hyderabad') {
    fs.mkdirSync(path.join(OUT, 'img'), {recursive:true});
    fs.copyFileSync(path.join(MEDIA_DIR, 'tsk-farmhouse-evening.webp'), path.join(OUT, 'img', 'tsk-farmhouse-evening.webp'));
    p.minutes = 8;
    continue;
  }
  if (p.slug === 'private-dining-kokapet') {
    p.platter = await processImage('/blog/media/party-platter.webp');
    if (!p.platter) throw new Error('Private dining platter missing');
    continue;
  }
  const body = await renderBody(p.body);
  if (p.slug === 'sankranti-catering-hyderabad') {
    const part = ext => fs.readFileSync(path.join(ROOT,'_blog','custom','sankranti.'+ext),'utf8');
    body.html = '<style>'+part('css')+'</style>'+body.html.replace('TSKQUOTEFORM',()=>part('html'))+'<script>'+part('js')+'</script>';
  }
  p.html = body.html;
  const v = p.video ? parseVideo(p.video) : null;
  if (p.video && !v) warn(`${p.file}: the video link is not a YouTube or Instagram link, so no video was added.`);
  p.videoHtml = v ? videoHtml(v) : '';
  p.hasVideo = body.hasVideo || !!v;
}
const live = posts.filter((p) => !p.skip);
const seen = new Set();
for (const p of live) { if (seen.has(p.slug)) warn(`Two posts share the web address /blog/${p.slug}/.`); seen.add(p.slug); }

if (live.length) {
  fs.copyFileSync(path.join(import.meta.dirname, 'blog.css'), path.join(OUT, 'blog.css'));
  const farmhouse = live.find(p => p.slug === 'farmhouse-catering-hyderabad');
  const related = ['private-dining-kokapet','small-group-catering-hyderabad','catering-in-kokapet'];
  for (const p of live) {
    let page = postPage(p, live.filter(o => o !== p).slice(0,3));
    if (p.slug === 'sankranti-catering-hyderabad') {
      page = page.replace(/<title>[^<]*<\/title>/, '<title>Sankranti Catering in Hyderabad 2027 | TSK</title>');
      const captions = {
        'tsk-farmhouse-evening-': 'Biryani and grilled chicken on a poolside table at night',
        'private-room-': 'Tables set with marigolds and burgundy napkins under pendant lights',
        'office-lunch-buffet-': 'Buffet with salads, pasta and covered serving dishes'
      };
      for (const [prefix, alt] of Object.entries(captions)) {
        page = page.replace(/<img class="bl-card__img"[^>]*>/g, img =>
          img.includes('/blog/img/' + prefix) ? img.replace('alt=""', 'alt="' + alt + '"') : img);
      }
    }
    if (farmhouse && related.includes(p.slug) && !page.includes('/blog/farmhouse-catering-hyderabad/')) {
      page = page.replace('</article>', '<p style="max-width:680px;margin:2rem auto;padding:1rem">Hosting at a villa? <a href="/blog/farmhouse-catering-hyderabad/">Plan farmhouse catering in Hyderabad</a> for dinner and overnight guests.</p></article>');
    }
    write(path.join(OUT,p.slug,'index.html'),page);
  }
  write(path.join(OUT, 'index.html'), blogIndexPage(live));
}

/* Fills the generated parts of index.html: the cards above the FAQs, and the "Stories" link in the top menu and the
   side panel. The link only exists while there is at least one published post, so it never points at a missing page. */
const fill = (html, name, content) => {
  const s = `<!-- ${name}:START -->`, e = `<!-- ${name}:END -->`;
  const a = html.indexOf(s), b = html.indexOf(e);
  if (a < 0 || b < a) throw new Error(`index.html is missing the ${s} / ${e} markers.`);
  const eol = html.includes('\r\n') ? '\r\n' : '\n'; // keep the file's own line endings so reruns never churn
  return html.slice(0, a + s.length) + eol + content.replace(/\r?\n/g, eol) + (content ? eol : '') + html.slice(b);
};
let nextHome = fill(indexHtml, 'BLOG', homeBlock(live));
nextHome = fill(nextHome, 'BLOG-NAV', live.length ? '      <li><a href="/blog/">Stories</a></li>' : '');
nextHome = fill(nextHome, 'BLOG-SHEET', live.length ? '    <li><a class="big" href="/blog/">Stories</a></li>' : '');
if (nextHome !== indexHtml) fs.writeFileSync(path.join(ROOT, 'index.html'), nextHome);
updateSitemap(live);

// Keep both text directories and the visible guide list in sync with the
// same publishable articles used by the sitemap, including cover checks.
function updateDirectories(posts) {
  const pages = [
    ['Home', '/'], ['Catering', '/catering/'], ['Menu', '/menu/'],
    ['Business information', '/ai-knowledge/'], ['Privacy policy', '/privacy.html'],
    ...(posts.length ? [['Food and catering guides', '/blog/']] : [])
  ];
  const guides = posts.map(p => [p.title, '/blog/' + p.slug + '/']);
  const markdown = ([title, url]) =>
    '- [' + title.replace(/\s+/g, ' ').replace(/[\\[\]]/g, '\\$&') + '](' + SITE + url + ')';
  const links = ['## Official pages', ...pages.map(markdown),
    ...(guides.length ? ['', '## Supporting guides', ...guides.map(markdown)] : [])].join('\n');
  const full = path.join(ROOT, 'llms-full.txt');
  const facts = fs.readFileSync(full, 'utf8');
  const start = facts.indexOf('## Official pages');
  const end = facts.indexOf('## Business facts');
  if (start < 0 || end <= start) throw new Error('Missing directory headings in llms-full.txt');
  const info = path.join(ROOT, 'ai-knowledge', 'index.html');
  const list = guides.map(([title, url]) => '  <li><a href="' + SITE + url + '">' + esc(title) + '</a></li>');
  const html = fill(fs.readFileSync(info, 'utf8'), 'GUIDES', list.length ? ['<ul>', ...list, '</ul>'].join('\n') : '');
  write(info, html);
  write(full, facts.slice(0, start) + links + '\n\n' + facts.slice(end));
  const directory = path.join(ROOT, 'llms.txt');
  write(directory, '# ' + BRAND + '\n\n> Telugu restaurant in Kokapet with private dining for up to 25 guests and multi-cuisine catering across Hyderabad. Catering for 8–200+ guests by custom quote. Call +91 99490 51777 or WhatsApp +91 93986 93051 to confirm availability.\n\nThese details refer only to the Kokapet restaurant at Shop No. 9 & 10, Raichandani Business Bay, Gandipet Main Road, Kokapet, Hyderabad 500075. Restaurant hours: 11 AM–11 PM daily. Catering coverage and availability are confirmed by the Kokapet team. Give separate counts for guests eating at the venue and anyone needing a packed meal. Confirm live cooking, staffing and equipment with TSK for the specific date and venue.\n\n' + links.replace('- [Catering](' + SITE + '/catering/)', '- [Catering](' + SITE + '/catering/)\n- [Official table reservation form](' + SITE + '/#reserve) – call +91 99490 51777 for groups of 10 or more; the restaurant confirms requests.') + '\n');
}
updateDirectories(live);


// The standalone catering landing page is maintained independently.
// Blog regeneration must never overwrite catering/index.html.

console.log(`Blog built: ${live.length} published post${live.length === 1 ? '' : 's'}${live.length ? ' (' + live.map((p) => p.slug).join(', ') + ')' : ''}.`);

