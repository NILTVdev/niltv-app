/**
 * GitHub-style Markdown for text members write. Raw HTML is never rendered and
 * link targets go through the library's safe-protocol check, so nothing in
 * the text can run in a reader's browser. `portal-image:{id}` points at an
 * image staff uploaded; `images` maps those ids to short-lived links.
 * `linkImages` (messages) turns any other image into a plain link, so a
 * message cannot load a picture from somewhere else into a reader's page.
 */
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

const PLUGINS = [remarkGfm, remarkBreaks];
const PORTAL_IMAGE = "portal-image:";

export function Markdown({
  text,
  images = {},
  linkImages = false,
  className = "md",
}: {
  text: string;
  images?: Record<string, string>;
  linkImages?: boolean;
  className?: string;
}) {
  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={PLUGINS}
        urlTransform={(url) =>
          url.startsWith(PORTAL_IMAGE) ? (images[url.slice(PORTAL_IMAGE.length)] ?? "") : defaultUrlTransform(url)
        }
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
          img: ({ node: _node, src, alt }) => {
            if (!src) return null;
            if (linkImages) {
              return (
                <a href={String(src)} target="_blank" rel="noopener noreferrer">
                  {alt || String(src)}
                </a>
              );
            }
            return <img src={String(src)} alt={alt ?? ""} loading="lazy" />;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
