import JSZip from 'jszip';

/**
 * 解析 EPUB 元数据（标题、作者、封面）与章节数，纯 JS 实现，不依赖 DOM。
 */
export async function parseEpub(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const meta = { title: '', author: '', cover: null, chapters: 0 };

  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) throw new Error('不是有效的 EPUB：缺少 META-INF/container.xml');
  const containerXml = await containerFile.async('string');
  const rootMatch = containerXml.match(/full-path="([^"]+)"/);
  if (!rootMatch) throw new Error('不是有效的 EPUB：找不到 OPF');
  const opfPath = rootMatch[1];
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error('不是有效的 EPUB：OPF 文件缺失');
  const opf = await opfFile.async('string');

  const title = opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
  const creator = opf.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i);
  if (title) meta.title = decodeEntities(title[1]).trim();
  if (creator) meta.author = decodeEntities(creator[1]).trim();

  const spine = opf.match(/<spine[\s\S]*?<\/spine>/i);
  if (spine) meta.chapters = (spine[0].match(/<itemref\b/g) || []).length;

  // 封面：EPUB3 properties="cover-image"，EPUB2 <meta name="cover" content="id">
  const items = [...opf.matchAll(/<item\b[^>]*>/gi)].map((m) => {
    const tag = m[0];
    const attrs = {};
    for (const a of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    return attrs;
  });
  let coverHref = null;
  const coverItem = items.find((it) => (it.properties || '').split(/\s+/).includes('cover-image'));
  if (coverItem) coverHref = coverItem.href;
  if (!coverHref) {
    const metaCover = opf.match(/<meta\b[^>]*name="cover"[^>]*content="([^"]+)"/i);
    if (metaCover) {
      const it = items.find((x) => x.id === metaCover[1]);
      if (it) coverHref = it.href;
    }
  }
  if (coverHref) {
    const full = decodeURIComponent(opfDir + coverHref).replace(/\/\.\//g, '/');
    const cf = zip.file(full) || zip.file(decodeURIComponent(full));
    if (cf) {
      const ext = (full.split('.').pop() || 'jpg').toLowerCase();
      meta.cover = { data: await cf.async('nodebuffer'), ext };
    }
  }
  return meta;
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
