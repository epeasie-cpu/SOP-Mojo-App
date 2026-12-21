import Script from "next/script";
import { metaPixelId, metaPixelNoscriptSrc, metaPixelSnippet } from "@/lib/meta-pixel";

export function MetaPixel() {
  const pixelId = metaPixelId();
  return (
    <>
      <Script id="meta-pixel" strategy="afterInteractive">
        {metaPixelSnippet(pixelId)}
      </Script>
      <noscript>
        {/* 1×1 Meta fallback. next/image would rewrite the Facebook URL. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img alt="" height="1" width="1" style={{ display: "none" }} src={metaPixelNoscriptSrc(pixelId)} />
      </noscript>
    </>
  );
}
