import JSZip from 'jszip';
import crypto from 'node:crypto';

function escapeXml(s = '') {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 把纯文本拆成章节：优先识别“第X章/回/节/卷/篇/则”“序”“后记”等标题行，否则按长度切分。
 */
export function splitChapters(text) {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').trim();
  const lines = normalized.split('\n');
  // 例：第一章 / 第十二回 大战 / 第三则 陋室铭 / 序章 / 楔子 / 后记 / Chapter 3 ...
  const headingRe = /^\s*(第[0-9零一二三四五六七八九十百千万〇两]+[章回节卷篇则部集](?:[\s　:：、.·—-].{0,30})?|序章?|楔子|引子|前言|后记|尾声|番外.{0,12}|Chapter\s+\d+.{0,40})\s*$/i;
  const chapters = [];
  let current = null;
  const pre = [];
  for (const line of lines) {
    if (headingRe.test(line)) {
      if (current) chapters.push(current);
      current = { title: line.trim(), paragraphs: [] };
    } else if (current) {
      if (line.trim()) current.paragraphs.push(line.trim());
    } else if (line.trim()) {
      pre.push(line.trim());
    }
  }
  if (current) chapters.push(current);

  if (chapters.length === 0) {
    // 没有可识别标题：按空行分段并按约 3000 字切章
    const paras = normalized.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    const out = [];
    let buf = [];
    let len = 0;
    for (const p of paras) {
      buf.push(p);
      len += p.length;
      if (len >= 3000) {
        out.push({ title: `第 ${out.length + 1} 节`, paragraphs: buf });
        buf = [];
        len = 0;
      }
    }
    if (buf.length) out.push({ title: `第 ${out.length + 1} 节`, paragraphs: buf });
    if (out.length === 0) out.push({ title: '正文', paragraphs: [normalized || '（空文件）'] });
    return out;
  }
  if (pre.length) {
    chapters.unshift({ title: '前言', paragraphs: pre });
  }
  return chapters;
}

export async function buildEpubFromText(rawText, rawTitle = '未命名', rawAuthor = '') {
  const chapters = splitChapters(rawText);
  const title = rawTitle.trim() || '未命名';
  const author = rawAuthor.trim();
  const uuid = crypto.randomUUID();
  const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const zip = new JSZip();
  // mimetype 必须是第一个文件且不压缩
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );

  const xhtmlHead = (t) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(t)}</title>
  <link rel="stylesheet" type="text/css" href="../style.css"/>
</head>`;

  // 扉页
  zip.file(
    'OEBPS/text/titlepage.xhtml',
    `${xhtmlHead(title)}
<body class="titlepage">
  <h1 class="book-title">${escapeXml(title)}</h1>
  ${author ? `<p class="book-author">${escapeXml(author)} 著</p>` : ''}
</body>
</html>`,
  );

  const chapterFiles = [];
  chapters.forEach((ch, i) => {
    const id = `ch${String(i + 1).padStart(3, '0')}`;
    const file = `text/${id}.xhtml`;
    const body = ch.paragraphs.map((p) => `    <p>${escapeXml(p)}</p>`).join('\n');
    const isPre = chapters.length > 1 && i === 0 && ch.title === '前言';
    zip.file(
      `OEBPS/${file}`,
      `${xhtmlHead(ch.title)}
<body>
  <section epub:type="${isPre ? 'preface' : 'chapter'}">
    <h2>${escapeXml(ch.title)}</h2>
${body}
  </section>
</body>
</html>`,
    );
    chapterFiles.push({ id, file, title: ch.title });
  });

  zip.file(
    'OEBPS/style.css',
    `@charset "utf-8";
body { margin: 0; padding: 0; line-height: 1.8; }
p { margin: 0 0 0.9em; text-indent: 2em; text-align: justify; }
h1, h2 { text-indent: 0; line-height: 1.4; font-weight: 600; }
h2 { margin: 1.2em 0 1em; font-size: 1.25em; }
.titlepage { text-align: center; padding-top: 32%; }
.titlepage .book-title { font-size: 2em; margin-bottom: 1.4em; }
.titlepage .book-author { text-indent: 0; opacity: 0.75; }`,
  );

  const manifestChapters = chapterFiles
    .map((c) => `    <item id="${c.id}" href="${c.file}" media-type="application/xhtml+xml"/>`)
    .join('\n');
  const spine = chapterFiles.map((c) => `    <itemref idref="${c.id}"/>`).join('\n');

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:${uuid}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>zh-CN</dc:language>
    ${author ? `<dc:creator>${escapeXml(author)}</dc:creator>` : ''}
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="titlepage" href="text/titlepage.xhtml" media-type="application/xhtml+xml"/>
${manifestChapters}
  </manifest>
  <spine toc="ncx">
    <itemref idref="titlepage"/>
${spine}
  </spine>
</package>`,
  );

  const navItems = chapterFiles
    .map((c) => `      <li><a href="${c.file}">${escapeXml(c.title)}</a></li>`)
    .join('\n');
  zip.file(
    'OEBPS/nav.xhtml',
    `${xhtmlHead('目录')}
<body>
  <nav epub:type="toc" id="toc">
    <h1>目录</h1>
    <ol>
${navItems}
    </ol>
  </nav>
</body>
</html>`,
  );

  const navPoints = chapterFiles
    .map(
      (c, i) => `    <navPoint id="np-${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeXml(c.title)}</text></navLabel>
      <content src="${c.file}"/>
    </navPoint>`,
    )
    .join('\n');
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:${uuid}"/>
    <meta name="dtb:depth" content="1"/>
  </head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <navMap>
${navPoints}
  </navMap>
</ncx>`,
  );

  const buffer = await zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/epub+zip', compression: 'DEFLATE' });
  return { buffer, title, author, chapters: chapterFiles.length };
}
