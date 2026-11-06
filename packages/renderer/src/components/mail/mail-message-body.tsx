"use client";

import { useEffect, useMemo, useRef, useState } from "react";

/** CSP for an email's HTML: no scripts, no network except (optionally) images.
 *  Remote images are off by default — they're how senders track opens. */
function buildSrcDoc(html: string, allowRemoteImages: boolean): string {
  const img = allowRemoteImages ? "data: https: http:" : "data:";
  const csp = `default-src 'none'; img-src ${img}; style-src 'unsafe-inline'; font-src data:;`;
  return `<!doctype html><html><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${csp}">`
    + `<base target="_blank">`
    + `<style>html,body{margin:0;padding:8px;background:#fff;color:#111;font-family:sans-serif;font-size:14px;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>`
    // The mail's own <meta http-equiv> (refresh, CSP) and <base> would override ours.
    + `</head><body>${html.replace(/<meta[^>]*http-equiv[^>]*>/gi, "").replace(/<base\b[^>]*>/gi, "")}</body></html>`;
}

/** Has the HTML any remote image a user might want to load? */
function hasRemoteImages(html: string): boolean {
  return /<img[^>]+src\s*=\s*["']?https?:/i.test(html) || /url\(\s*["']?https?:/i.test(html);
}

/**
 * One message body. HTML renders in a sandboxed iframe: no allow-scripts, so
 * nothing in the mail runs; allow-same-origin only so we can size the frame
 * to its content; links open in a new tab outside the sandbox.
 */
export function MailMessageBody({ html, text }: { html: string | null; text: string }) {
  const [showImages, setShowImages] = useState(false);
  const [showHtml, setShowHtml] = useState(true);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(120);
  const srcDoc = useMemo(() => (html ? buildSrcDoc(html, showImages) : ""), [html, showImages]);
  const remote = useMemo(() => (html ? hasRemoteImages(html) : false), [html]);

  useEffect(() => {
    setHeight(120);
  }, [srcDoc]);

  const fit = () => {
    const doc = frameRef.current?.contentDocument;
    if (doc) setHeight(Math.min(Math.max(doc.documentElement.scrollHeight, 60), 4000));
  };

  if (!html || !showHtml) {
    return (
      <div>
        <pre className="whitespace-pre-wrap break-words font-sans text-md text-text m-0">{text || "(empty message)"}</pre>
        {html && (
          <button className="mt-2 text-xs text-blue hover:underline bg-transparent border-none cursor-pointer p-0" onClick={() => setShowHtml(true)}>
            Show formatted version
          </button>
        )}
      </div>
    );
  }

  return (
    <div>
      {(remote || text) && (
        <div className="flex items-center gap-3 mb-1.5 text-xs text-overlay0">
          {remote && !showImages && (
            <>
              <span>Remote images are blocked.</span>
              <button className="text-blue hover:underline bg-transparent border-none cursor-pointer p-0" onClick={() => setShowImages(true)}>
                Load images
              </button>
            </>
          )}
          {text && (
            <button className="text-blue hover:underline bg-transparent border-none cursor-pointer p-0 ml-auto" onClick={() => setShowHtml(false)}>
              Plain text
            </button>
          )}
        </div>
      )}
      <iframe
        ref={frameRef}
        title="Message"
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={srcDoc}
        onLoad={fit}
        className="w-full rounded border border-surface0 bg-white"
        style={{ height }}
      />
    </div>
  );
}
