export const DEFAULT_META_PIXEL_ID = "1730289554295120";
export const PURCHASE_STORAGE_PREFIX = "meta-purchase:";
export const INITIATE_CHECKOUT_STORAGE_PREFIX = "meta-initiate-checkout:";

const PIXEL_ID_PATTERN = /^[0-9]{8,20}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const PRODUCT_SLUG_PATTERN = /^[a-z][a-z0-9_-]{0,80}$/;
const INITIATE_CHECKOUT_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,80}:\d{1,9}$/;

export function metaPixelId(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.NEXT_PUBLIC_META_PIXEL_ID?.trim() ?? "";
  if (PIXEL_ID_PATTERN.test(configured)) return configured;
  return DEFAULT_META_PIXEL_ID;
}

function pixelIdForSnippet(pixelId: string): string {
  return PIXEL_ID_PATTERN.test(pixelId) ? pixelId : DEFAULT_META_PIXEL_ID;
}

/** Standard Meta base code. The fbq stub queues calls until fbevents.js loads. */
export function metaPixelSnippet(pixelId: string): string {
  const id = JSON.stringify(pixelIdForSnippet(pixelId));
  return `!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window,document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
fbq('init',${id});
fbq('track','PageView');`;
}

export function metaPixelNoscriptSrc(pixelId: string): string {
  const id = encodeURIComponent(pixelIdForSnippet(pixelId));
  return `https://www.facebook.com/tr?id=${id}&ev=PageView&noscript=1`;
}

export type PurchaseEvent = {
  value: number;
  currency: string;
  content_name: string;
  eventID: string;
};

export type CheckoutPurchaseSource = {
  sessionId: string;
  status: string;
  paymentStatus: string;
  /**
   * Stripe Checkout Session.livemode. False means the charge was created with test keys.
   * The complete page does not read this flag for the receipt; Purchase tracking does.
   */
  livemode: boolean;
  /**
   * Catalog setting used to choose the secret key that retrieved the session.
   * Test mode is the default, so a test checkout must not emit Purchase.
   */
  stripeMode: "test" | "live";
  amountTotalCents: number | null;
  currency: string | null;
  contentName: string;
};

/**
 * Purchase is emitted only for a server-verified live Checkout Session that is
 * complete and paid.
 *
 * Test vs live: the pay app stores the active mode on the catalog
 * (`settings.stripeMode`) and retrieves the session with that mode's secret.
 * `session.livemode` is the mode Stripe recorded on the charge. Both have to
 * be live. Open, expired, unpaid, pending, failed, missing, and
 * `no_payment_required` sessions return null. Value is major units
 * (`amount_total / 100`); currency is uppercase.
 */
export function purchaseEventFromCheckout(source: CheckoutPurchaseSource): PurchaseEvent | null {
  const sessionId = source.sessionId.trim();
  if (!sessionId.startsWith("cs_")) return null;
  if (source.stripeMode !== "live") return null;
  if (source.livemode !== true) return null;
  if (source.status !== "complete") return null;
  if (source.paymentStatus !== "paid") return null;
  if (typeof source.amountTotalCents !== "number" || !Number.isFinite(source.amountTotalCents)) return null;
  if (source.amountTotalCents < 0) return null;
  const currency = source.currency?.trim().toUpperCase() ?? "";
  if (!CURRENCY_PATTERN.test(currency)) return null;
  const contentName = source.contentName.trim();
  if (!contentName) return null;
  return {
    value: majorCurrencyUnits(source.amountTotalCents),
    currency,
    content_name: contentName,
    eventID: sessionId,
  };
}

/** Stripe `amount_total` is in the smallest unit. USD uses cents. */
export function majorCurrencyUnits(amountCents: number): number {
  return Math.round(amountCents) / 100;
}

export function purchaseStorageKey(sessionId: string): string {
  return `${PURCHASE_STORAGE_PREFIX}${sessionId}`;
}

export type ClaimedSessionRef = { current: string | null };

export type KeyValueStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

/**
 * One Purchase per Checkout Session. The ref blocks a second effect run on the
 * same mount (React Strict Mode). sessionStorage blocks a refresh.
 * Returns true only for the caller that should fire.
 */
export function claimPurchaseEvent(
  sessionId: string,
  claimed: ClaimedSessionRef,
  storage: KeyValueStore | null,
): boolean {
  const id = sessionId.trim();
  if (!id.startsWith("cs_")) return false;
  if (claimed.current === id) return false;
  const key = purchaseStorageKey(id);
  try {
    if (storage?.getItem(key) === "1") {
      claimed.current = id;
      return false;
    }
  } catch {
    // Private-mode storage can throw. The ref still covers this document.
  }
  claimed.current = id;
  try {
    storage?.setItem(key, "1");
  } catch {
    // Same-document ref already blocks a second fire.
  }
  return true;
}

export type InitiateCheckoutEvent = {
  value: number;
  currency: string;
  content_name: string;
  /** Product slug and price in cents. Not sent to Meta. */
  dedupeKey: string;
};

export type InitiateCheckoutSource = {
  slug: string;
  /**
   * Catalog setting (`settings.stripeMode`) and the Stripe key mode passed to
   * checkout as `mode`. Test mode is the default, so a test checkout must not
   * emit InitiateCheckout.
   */
  stripeMode: "test" | "live";
  amountCents: number | null;
  currency: string | null;
  contentName: string;
};

/**
 * InitiateCheckout is emitted only when checkout is in live mode.
 *
 * Test vs live: the pay app stores the active mode on the catalog
 * (`settings.stripeMode`) and passes that same value to the checkout screen
 * as `mode`. A test checkout returns null. Value is major units
 * (`priceCents / 100`); currency is uppercase; content_name is the product title.
 * The dedupe key is the product slug and the price in cents.
 */
export function initiateCheckoutEventFromProduct(source: InitiateCheckoutSource): InitiateCheckoutEvent | null {
  if (source.stripeMode !== "live") return null;
  const slug = source.slug.trim().toLowerCase();
  if (!PRODUCT_SLUG_PATTERN.test(slug)) return null;
  if (typeof source.amountCents !== "number" || !Number.isFinite(source.amountCents)) return null;
  if (source.amountCents < 0) return null;
  const amountCents = Math.round(source.amountCents);
  const currency = source.currency?.trim().toUpperCase() ?? "";
  if (!CURRENCY_PATTERN.test(currency)) return null;
  const contentName = source.contentName.trim();
  if (!contentName) return null;
  const dedupeKey = `${slug}:${amountCents}`;
  if (!INITIATE_CHECKOUT_KEY_PATTERN.test(dedupeKey)) return null;
  return {
    value: majorCurrencyUnits(amountCents),
    currency,
    content_name: contentName,
    dedupeKey,
  };
}

export function initiateCheckoutStorageKey(dedupeKey: string): string {
  return `${INITIATE_CHECKOUT_STORAGE_PREFIX}${dedupeKey}`;
}

/**
 * One InitiateCheckout per product slug and price. The ref blocks a second
 * effect run on the same mount (React Strict Mode). sessionStorage blocks a
 * refresh during the same browser session. Returns true only for the caller
 * that should fire.
 */
export function claimInitiateCheckoutEvent(
  dedupeKey: string,
  claimed: ClaimedSessionRef,
  storage: KeyValueStore | null,
): boolean {
  const key = dedupeKey.trim();
  if (!INITIATE_CHECKOUT_KEY_PATTERN.test(key)) return false;
  if (claimed.current === key) return false;
  const storageKey = initiateCheckoutStorageKey(key);
  try {
    if (storage?.getItem(storageKey) === "1") {
      claimed.current = key;
      return false;
    }
  } catch {
    // Private-mode storage can throw. The ref still covers this document.
  }
  claimed.current = key;
  try {
    storage?.setItem(storageKey, "1");
  } catch {
    // Same-document ref already blocks a second fire.
  }
  return true;
}

export type MetaEventParams = {
  value: number;
  currency: string;
  content_name: string;
};

export type MetaFbq = (
  command: "track",
  name: "Purchase" | "InitiateCheckout",
  params: MetaEventParams,
  options?: { eventID: string },
) => void;

export type FbqHost = {
  fbq?: MetaFbq;
};

export type PurchaseClock = {
  setInterval(callback: () => void, ms?: number): number;
  clearInterval(id: number): void;
  setTimeout(callback: () => void, ms?: number): number;
  clearTimeout(id: number): void;
};

declare global {
  interface Window {
    fbq?: MetaFbq;
    _fbq?: MetaFbq;
  }
}

export type FbqReadyOptions = { intervalMs?: number; timeoutMs?: number };

/**
 * Calls fbq immediately when the layout stub exists (the stub queues until
 * fbevents.js finishes). If the tracker effect runs first, poll briefly.
 * Purchase and InitiateCheckout both use this so script timing is handled once.
 */
export function trackWhenFbqReady(
  host: FbqHost,
  clock: PurchaseClock,
  call: (fbq: MetaFbq) => void,
  options?: FbqReadyOptions,
): void {
  const intervalMs = options?.intervalMs ?? 50;
  const timeoutMs = options?.timeoutMs ?? 10_000;
  let sent = false;
  const send = () => {
    if (sent) return true;
    if (typeof host.fbq !== "function") return false;
    call(host.fbq);
    sent = true;
    return true;
  };
  if (send()) return;
  let intervalId = 0;
  let timeoutId = 0;
  const stop = () => {
    clock.clearInterval(intervalId);
    clock.clearTimeout(timeoutId);
  };
  intervalId = clock.setInterval(() => {
    if (!send()) return;
    stop();
  }, intervalMs);
  timeoutId = clock.setTimeout(stop, timeoutMs);
}

/**
 * Calls fbq immediately when the layout stub exists (the stub queues until
 * fbevents.js finishes). If the tracker effect runs first, poll briefly.
 */
export function trackPurchaseWhenReady(
  event: PurchaseEvent,
  host: FbqHost,
  clock: PurchaseClock,
  options?: FbqReadyOptions,
): void {
  if (!event.eventID.startsWith("cs_")) return;
  if (!Number.isFinite(event.value) || event.value < 0) return;
  if (!CURRENCY_PATTERN.test(event.currency)) return;
  if (!event.content_name.trim()) return;
  trackWhenFbqReady(
    host,
    clock,
    (fbq) => {
      fbq(
        "track",
        "Purchase",
        { value: event.value, currency: event.currency, content_name: event.content_name },
        { eventID: event.eventID },
      );
    },
    options,
  );
}

/**
 * Same readiness poll as Purchase. InitiateCheckout has no Meta eventID;
 * the browser dedupes with the slug/price ref and sessionStorage claim.
 */
export function trackInitiateCheckoutWhenReady(
  event: InitiateCheckoutEvent,
  host: FbqHost,
  clock: PurchaseClock,
  options?: FbqReadyOptions,
): void {
  if (!INITIATE_CHECKOUT_KEY_PATTERN.test(event.dedupeKey)) return;
  if (!Number.isFinite(event.value) || event.value < 0) return;
  if (!CURRENCY_PATTERN.test(event.currency)) return;
  if (!event.content_name.trim()) return;
  trackWhenFbqReady(
    host,
    clock,
    (fbq) => {
      fbq("track", "InitiateCheckout", {
        value: event.value,
        currency: event.currency,
        content_name: event.content_name,
      });
    },
    options,
  );
}
