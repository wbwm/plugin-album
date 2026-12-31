/** @jsxImportSource @openrin/jsx */
import { defineSsrPlugin } from "@openrin/plugin-kernel/ssr";
import type { RinTheme, ThemeSiteViewModel } from "@openrin/theme-sdk";

interface AlbumPhoto {
  id: string;
  kind: "moment" | "entry";
  url: string;
  original: string;
  date: string;
  href?: string;
  title?: string;
  excerpt?: string;
  authorName?: string;
  noteId?: number;
}

interface AlbumPageData {
  photos: AlbumPhoto[];
}

const NAV_LABEL: Record<string, string> = {
  "zh-CN": "相册",
  "zh-TW": "相簿",
  ja: "アルバム",
  en: "Album",
};

function stripQuery(url: string): string {
  return url.split("#")[0]!.split("?")[0]!;
}

/** /blob/_variants/uploads/a/b.webp/md.webp -> /blob/uploads/a/b.webp */
function toOriginal(url: string): string {
  const clean = stripQuery(url);
  const m = clean.match(/\/blob\/_variants\/(.+\.(?:webp|jpe?g|png|gif|avif|svg))\/[^/]+$/i);
  if (m) return `/blob/${m[1]}`;
  return clean;
}

function absUrl(raw: string): string {
  const t = String(raw || "").trim();
  if (!t) return "";
  if (t.startsWith("/") && !t.startsWith("//")) return t;
  if (/^https?:\/\//i.test(t)) return t;
  return "";
}

function plainText(md: string | null | undefined): string {
  return String(md || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#>*_~\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function momentImages(html: string): Array<{ display: string; original: string }> {
  const out: Array<{ display: string; original: string }> = [];
  const re = /<img\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(tag);
    const dataSrcMatch = /\bdata-src=["']([^"']+)["']/i.exec(tag);
    const origMatch = /\bdata-rin-original-src=["']([^"']+)["']/i.exec(tag);
    const src = srcMatch?.[1] || dataSrcMatch?.[1] || "";
    const orig = origMatch?.[1] || "";
    const display = absUrl(src) || absUrl(orig);
    if (!display) continue;
    const original = absUrl(orig) || stripQuery(display);
    out.push({ display, original });
  }
  return out;
}

function isSafeSlug(slug: string): boolean {
  return Boolean(slug) && /^[A-Za-z0-9._~\-%]+$/.test(slug);
}

export const albumSsrPlugin = defineSsrPlugin({
  id: "album",
  inject: { required: ["ssr"] },
  apply(ctx) {
    const ssr = ctx.require("ssr");
    ctx.onDispose(
      ssr.addNavItem(
        (site) => {
          const s = site as unknown as ThemeSiteViewModel;
          const loc = s.locale || "zh-CN";
          return { label: NAV_LABEL[loc] || NAV_LABEL["zh-CN"]!, path: "/album" };
        },
        { order: 40 },
      ),
    );

    ctx.onDispose(
      ssr.addPage({
        id: "album",
        match: (path) => {
          const norm = path.replace(/\/index\.html$/i, "").replace(/\/+$/, "") || "/";
          return norm === "/album" ? {} : null;
        },
        mirrorPaths: ({ locales, defaultLocale }) => [
          "/album",
          ...locales.filter((l) => l !== defaultLocale).map((l) => `/${l}/album`),
        ],
        async load({ db, locale, preloadedSite }) {
          const site = preloadedSite as unknown as Record<string, unknown>;
          const i18n = (site?.i18n ?? {}) as { defaultLocale?: string };
          const defaultLocale = i18n.defaultLocale || "zh-CN";
          const curLocale = locale || defaultLocale;
          const prefix = curLocale === defaultLocale ? "" : `/${curLocale}`;
          const photos: AlbumPhoto[] = [];

          try {
            const database = db as unknown as D1Database;
            const [entriesRes, transRes, momentsRes] = await Promise.all([
              database
                .prepare(
                  `SELECT e.id AS id, e.slug AS slug, e.cover_image AS coverImage,
                          COALESCE(e.published_at, e.created_at) AS publishedAt,
                          u.display_name AS displayName, u.username AS username
                     FROM entries e
                     LEFT JOIN users u ON u.id = e.author_id
                    WHERE e.status = 'published' AND e.type = 'post' AND e.listed = 1
                      AND e.cover_image IS NOT NULL AND e.cover_image != ''
                      AND e.published_at IS NOT NULL
                    ORDER BY e.published_at DESC
                    LIMIT 500`,
                )
                .all<Record<string, unknown>>(),
              database
                .prepare(
                  `SELECT t.entry_id AS entryId, t.locale AS locale, t.title AS title, t.summary AS summary
                     FROM entry_translations t
                     JOIN entries e ON e.id = t.entry_id
                    WHERE e.status = 'published' AND e.type = 'post' AND e.listed = 1
                      AND e.cover_image IS NOT NULL AND e.cover_image != ''`,
                )
                .all<Record<string, unknown>>(),
              database
                .prepare(
                  `SELECT m.id AS id, m.content_md AS contentMd, m.rendered_html AS renderedHtml,
                          m.media_json AS mediaJson, m.created_at AS createdAt,
                          u.display_name AS displayName, u.username AS username
                     FROM moments m
                     LEFT JOIN users u ON u.id = m.author_id
                    ORDER BY m.created_at DESC
                    LIMIT 500`,
                )
                .all<Record<string, unknown>>(),
            ]);

            const entries = Array.isArray(entriesRes?.results) ? entriesRes.results : [];
            const trans = Array.isArray(transRes?.results) ? transRes.results : [];
            const moments = Array.isArray(momentsRes?.results) ? momentsRes.results : [];

            const transById = new Map<string, Array<Record<string, unknown>>>();
            for (const row of trans) {
              const key = String(row.entryId ?? "");
              const list = transById.get(key);
              if (list) list.push(row);
              else transById.set(key, [row]);
            }

            for (const row of entries) {
              const cover = absUrl(String(row.coverImage ?? ""));
              if (!cover) continue;
              const id = String(row.id ?? "");
              const slug = String(row.slug ?? "");
              const list = transById.get(id) ?? [];
              const pick =
                list.find((t) => t.locale === curLocale) ??
                list.find((t) => t.locale === defaultLocale) ??
                list[0];
              const authorName = String(row.displayName ?? row.username ?? "").trim();
              const publishedAt = String(row.publishedAt ?? "");
              const href = isSafeSlug(slug) ? `${prefix}/post/${slug}` : `${prefix}/`;
              photos.push({
                id: `p${id}`,
                kind: "entry",
                url: cover,
                original: toOriginal(cover),
                date: publishedAt,
                href,
                title: String(pick?.title ?? slug),
                excerpt: String(pick?.summary ?? ""),
                authorName,
              });
            }

            for (const row of moments) {
              const id = String(row.id ?? "");
              const createdAt = String(row.createdAt ?? "");
              const md = String(row.contentMd ?? "");
              const html = String(row.renderedHtml ?? "");
              const authorName = String(row.displayName ?? row.username ?? "").trim();
              const plain = plainText(md || html);
              const title = plain ? (plain.length > 42 ? `${plain.slice(0, 42)}…` : plain) : "";
              const imgs = momentImages(html);
              let media: string[] = [];
              try {
                const parsed = JSON.parse(String(row.mediaJson ?? "[]"));
                if (Array.isArray(parsed)) media = parsed.map((u) => absUrl(String(u))).filter(Boolean);
              } catch {
                media = [];
              }
              for (const mUrl of media) {
                if (!imgs.some((im) => im.display === mUrl || im.original === stripQuery(mUrl))) {
                  imgs.push({ display: mUrl, original: stripQuery(mUrl) });
                }
              }
              imgs.forEach((im, idx) => {
                photos.push({
                  id: `m${id}-${idx}`,
                  kind: "moment",
                  url: im.display,
                  original: im.original,
                  date: createdAt,
                  title,
                  excerpt: plain,
                  authorName,
                  noteId: Number(id),
                });
              });
            }
          } catch {
            // Database not ready or tables missing: render an empty album.
          }

          photos.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
          return { data: { photos } satisfies AlbumPageData, site: preloadedSite };
        },
        render({ data, theme, site, render, slots }) {
          const t = theme as unknown as RinTheme;
          const s = site as unknown as ThemeSiteViewModel;
          const d = (data as AlbumPageData) || { photos: [] };
          if (t.pages.Album) {
            return t.pages.Album({
              model: { site: s, photos: d.photos },
              slots: { ...slots } as never,
              render: render as never,
            });
          }
          const Layout = t.Layout;
          return (
            <Layout site={s} render={render as never} headerActions={slots.headerActions as never} title="Album">
              <div />
            </Layout>
          );
        },
      }),
    );
  },
});

export default albumSsrPlugin;
