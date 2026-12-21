import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { embedFramePolicy } from "@/lib/embed-frame";
import {
  capiEventSourceUrl,
  capiPurchaseBody,
  hashMetaEmail,
  livePaidCheckout,
  reportStripePurchaseToMeta,
  sendCapiPurchase,
  type CapiPurchaseBody,
} from "@/lib/meta-capi";
import {
  claimInitiateCheckoutEvent,
  claimPurchaseEvent,
  DEFAULT_META_PIXEL_ID,
  initiateCheckoutEventFromProduct,
  majorCurrencyUnits,
  metaPixelId,
  metaPixelNoscriptSrc,
  metaPixelSnippet,
  purchaseEventFromCheckout,
  trackInitiateCheckoutWhenReady,
  trackPurchaseWhenReady,
  type CheckoutPurchaseSource,
  type InitiateCheckoutEvent,
  type InitiateCheckoutSource,
  type PurchaseClock,
  type PurchaseEvent,
} from "@/lib/meta-pixel";
import type { IncomingStripeEvent } from "@/lib/stripe-events";

const BUYER_EMAIL_HASH = "6a6c26195c3682faa816966af789717c3bfa834eee6c599d667d2b3429c27cfd";

function env(values: Record<string, string> = {}): NodeJS.ProcessEnv {
  return values as unknown as NodeJS.ProcessEnv;
}

function stubFetch(status = 200, body = "{}") {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(body, { status });
  };
  return { calls, fetchImpl };
}

function paidSource(overrides: Partial<CheckoutPurchaseSource> = {}): CheckoutPurchaseSource {
  return {
    sessionId: "cs_live_123",
    status: "complete",
    paymentStatus: "paid",
    livemode: true,
    stripeMode: "live",
    amountTotalCents: 1998,
    currency: "usd",
    contentName: "Builder Pro",
    ...overrides,
  };
}

function memoryStore() {
  const values = new Map<string, string>();
  return {
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
  };
}

function purchaseEvent(): PurchaseEvent {
  const event = purchaseEventFromCheckout(paidSource());
  if (!event) throw new Error("expected a purchase event");
  return event;
}

function clock(): PurchaseClock & { fire(): void; timeout: () => void } {
  let tick: (() => void) | null = null;
  let giveUp: (() => void) | null = null;
  return {
    setInterval(callback) {
      tick = callback;
      return 7;
    },
    clearInterval() {
      tick = null;
    },
    setTimeout(callback) {
      giveUp = callback;
      return 8;
    },
    clearTimeout() {
      giveUp = null;
    },
    fire() {
      tick?.();
    },
    timeout() {
      giveUp?.();
    },
  };
}

function paidWebhook(overrides: Record<string, unknown> = {}, type = "checkout.session.completed"): IncomingStripeEvent {
  return {
    id: "evt_1",
    type,
    data: {
      object: {
        id: "cs_live_123",
        livemode: true,
        status: "complete",
        payment_status: "paid",
        amount_total: 1998,
        currency: "usd",
        created: 1_700_000_000,
        customer_details: { email: "Buyer@Example.com" },
        metadata: { product_id: "builder_pro", email: "buyer@example.com", entitlements: "builder_pro" },
        ...overrides,
      },
    },
  };
}

function sampleBody(): CapiPurchaseBody {
  const purchase = livePaidCheckout(paidWebhook(), 1_700_000_000);
  if (!purchase) throw new Error("expected a live paid checkout");
  const body = capiPurchaseBody(purchase, {
    contentName: "Builder Pro",
    eventSourceUrl: "https://pay.sopmojo.com/checkout/builder_pro/complete?session_id=cs_live_123",
  });
  if (!body) throw new Error("expected a capi body");
  return body;
}

describe("Meta Purchase pixel", () => {
  it("formats value in major units and currency in uppercase", () => {
    expect(majorCurrencyUnits(1998)).toBe(19.98);
    expect(majorCurrencyUnits(1)).toBe(0.01);
    expect(majorCurrencyUnits(0)).toBe(0);
    expect(purchaseEventFromCheckout(paidSource())).toEqual({
      value: 19.98,
      currency: "USD",
      content_name: "Builder Pro",
      eventID: "cs_live_123",
    });
    expect(purchaseEventFromCheckout(paidSource({ currency: " usd " }))?.currency).toBe("USD");
  });

  it("fires only for a live, complete, paid Checkout Session", () => {
    expect(purchaseEventFromCheckout(paidSource())).not.toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ stripeMode: "test", livemode: true }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ stripeMode: "live", livemode: false }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ status: "open" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ status: "expired" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ status: "unknown" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ paymentStatus: "unpaid" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ paymentStatus: "no_payment_required" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ paymentStatus: "" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ sessionId: "" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ sessionId: "sess_123" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ amountTotalCents: null }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ amountTotalCents: -1 }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ currency: "US" }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ contentName: "  " }))).toBeNull();
    expect(purchaseEventFromCheckout(paidSource({ amountTotalCents: 0 }))?.value).toBe(0);
  });

  it("uses the ref and sessionStorage so a remount or refresh does not fire twice", () => {
    const storage = memoryStore();
    const claimed = { current: null as string | null };
    expect(claimPurchaseEvent("cs_live_123", claimed, storage)).toBe(true);
    expect(claimed.current).toBe("cs_live_123");
    expect(storage.getItem("meta-purchase:cs_live_123")).toBe("1");
    expect(claimPurchaseEvent("cs_live_123", claimed, storage)).toBe(false);

    const refreshed = { current: null as string | null };
    expect(claimPurchaseEvent("cs_live_123", refreshed, storage)).toBe(false);
    expect(refreshed.current).toBe("cs_live_123");

    const next = { current: null as string | null };
    expect(claimPurchaseEvent("cs_live_456", next, storage)).toBe(true);
    expect(claimPurchaseEvent("not-a-session", { current: null }, storage)).toBe(false);
  });

  it("still claims once when sessionStorage throws", () => {
    const claimed = { current: null as string | null };
    const storage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("denied");
      },
    };
    expect(claimPurchaseEvent("cs_live_123", claimed, storage)).toBe(true);
    expect(claimPurchaseEvent("cs_live_123", claimed, storage)).toBe(false);
  });

  it("calls fbq with the Checkout Session id and waits for the pixel stub", () => {
    const event = purchaseEvent();
    const fbq = vi.fn();
    const ready = clock();
    trackPurchaseWhenReady(event, { fbq }, ready);
    expect(fbq).toHaveBeenCalledTimes(1);
    expect(fbq).toHaveBeenCalledWith(
      "track",
      "Purchase",
      { value: 19.98, currency: "USD", content_name: "Builder Pro" },
      { eventID: "cs_live_123" },
    );
    ready.fire();
    expect(fbq).toHaveBeenCalledTimes(1);

    const host: { fbq?: typeof fbq } = {};
    const waiting = clock();
    const late = vi.fn();
    trackPurchaseWhenReady(event, host, waiting);
    waiting.fire();
    expect(late).not.toHaveBeenCalled();
    host.fbq = late;
    waiting.fire();
    waiting.fire();
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith(
      "track",
      "Purchase",
      { value: 19.98, currency: "USD", content_name: "Builder Pro" },
      { eventID: "cs_live_123" },
    );
  });

  it("installs the base pixel without an env var and leaves the pixel hosts unblocked", () => {
    expect(metaPixelId(env())).toBe(DEFAULT_META_PIXEL_ID);
    expect(metaPixelId(env({ NEXT_PUBLIC_META_PIXEL_ID: "123456789012345" }))).toBe("123456789012345");
    expect(metaPixelId(env({ NEXT_PUBLIC_META_PIXEL_ID: "not-a-pixel" }))).toBe(DEFAULT_META_PIXEL_ID);
    const snippet = metaPixelSnippet(DEFAULT_META_PIXEL_ID);
    expect(snippet).toContain("https://connect.facebook.net/en_US/fbevents.js");
    expect(snippet).toContain(`fbq('init',"${DEFAULT_META_PIXEL_ID}")`);
    expect(snippet).toContain("fbq('track','PageView')");
    expect(snippet).toContain("n.queue.push(arguments)");
    expect(metaPixelNoscriptSrc(DEFAULT_META_PIXEL_ID)).toBe(
      `https://www.facebook.com/tr?id=${DEFAULT_META_PIXEL_ID}&ev=PageView&noscript=1`,
    );

    const layout = readFileSync(path.join(process.cwd(), "app/layout.tsx"), "utf8");
    const pixel = readFileSync(path.join(process.cwd(), "components/MetaPixel.tsx"), "utf8");
    const tracker = readFileSync(path.join(process.cwd(), "components/MetaPurchaseTracker.tsx"), "utf8");
    const page = readFileSync(path.join(process.cwd(), "app/checkout/[slug]/complete/page.tsx"), "utf8");
    expect(layout).toContain("<MetaPixel />");
    expect(pixel).toContain('strategy="afterInteractive"');
    expect(pixel).toContain("<noscript>");
    expect(tracker).toContain("useRef");
    expect(tracker).toContain("claimPurchaseEvent");
    expect(tracker).toContain("sessionStorage");
    expect(page).toContain("purchaseEventFromCheckout");
    expect(page).toContain("session.livemode");
    expect(page).toContain("session.amount_total");
    expect(page).toContain("stripeMode: snapshot.settings.stripeMode");
    expect(page).toContain("<MetaPurchaseTracker");

    const policy = embedFramePolicy();
    expect(policy.startsWith("frame-ancestors ")).toBe(true);
    expect(policy).not.toMatch(/connect-src|script-src|img-src|default-src/);
    const config = readFileSync(path.join(process.cwd(), "next.config.ts"), "utf8");
    const proxy = readFileSync(path.join(process.cwd(), "proxy.ts"), "utf8");
    expect(config).not.toMatch(/connect-src|script-src|img-src/);
    expect(proxy).not.toMatch(/connect-src|script-src|img-src/);
    expect(existsSync(path.join(process.cwd(), "vercel.json"))).toBe(false);
    expect(existsSync(path.join(process.cwd(), "middleware.ts"))).toBe(false);
  });
});

function checkoutSource(overrides: Partial<InitiateCheckoutSource> = {}): InitiateCheckoutSource {
  return {
    slug: "builder_pro",
    stripeMode: "live",
    amountCents: 3900,
    currency: "usd",
    contentName: "Builder Pro",
    ...overrides,
  };
}

function initiateEvent(): InitiateCheckoutEvent {
  const event = initiateCheckoutEventFromProduct(checkoutSource());
  if (!event) throw new Error("expected an initiate checkout event");
  return event;
}

describe("Meta InitiateCheckout pixel", () => {
  it("formats value in major units, currency in uppercase, and content_name as the product title", () => {
    expect(initiateCheckoutEventFromProduct(checkoutSource())).toEqual({
      value: 39,
      currency: "USD",
      content_name: "Builder Pro",
      dedupeKey: "builder_pro:3900",
    });
    expect(initiateCheckoutEventFromProduct(checkoutSource({ amountCents: 1998 }))).toMatchObject({
      value: 19.98,
      currency: "USD",
      content_name: "Builder Pro",
    });
    expect(initiateCheckoutEventFromProduct(checkoutSource({ currency: " usd " }))?.currency).toBe("USD");
    expect(initiateCheckoutEventFromProduct(checkoutSource({ currency: "eur", contentName: "  Offers guide  " }))).toMatchObject({
      currency: "EUR",
      content_name: "Offers guide",
    });
    expect(initiateCheckoutEventFromProduct(checkoutSource())?.value).not.toBe(3900);
  });

  it("fires only in live mode", () => {
    expect(initiateCheckoutEventFromProduct(checkoutSource())).not.toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ stripeMode: "test" }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ slug: "" }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ slug: "Bad Slug" }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ amountCents: null }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ amountCents: -1 }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ amountCents: Number.NaN }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ currency: "US" }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ currency: null }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ contentName: "  " }))).toBeNull();
    expect(initiateCheckoutEventFromProduct(checkoutSource({ amountCents: 0 }))?.value).toBe(0);
  });

  it("uses the ref and sessionStorage keyed by slug and price so a remount or refresh does not fire twice", () => {
    const storage = memoryStore();
    const claimed = { current: null as string | null };
    expect(claimInitiateCheckoutEvent("builder_pro:3900", claimed, storage)).toBe(true);
    expect(claimed.current).toBe("builder_pro:3900");
    expect(storage.getItem("meta-initiate-checkout:builder_pro:3900")).toBe("1");
    expect(claimInitiateCheckoutEvent("builder_pro:3900", claimed, storage)).toBe(false);

    const refreshed = { current: null as string | null };
    expect(claimInitiateCheckoutEvent("builder_pro:3900", refreshed, storage)).toBe(false);
    expect(refreshed.current).toBe("builder_pro:3900");

    const otherPrice = { current: null as string | null };
    expect(claimInitiateCheckoutEvent("builder_pro:39000", otherPrice, storage)).toBe(true);
    const otherSlug = { current: null as string | null };
    expect(claimInitiateCheckoutEvent("flowchart_plus:1900", otherSlug, storage)).toBe(true);
    expect(claimInitiateCheckoutEvent("not a key", { current: null }, storage)).toBe(false);
    expect(claimInitiateCheckoutEvent("builder_pro:", { current: null }, storage)).toBe(false);
  });

  it("still claims once when sessionStorage throws", () => {
    const claimed = { current: null as string | null };
    const storage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("denied");
      },
    };
    expect(claimInitiateCheckoutEvent("builder_pro:3900", claimed, storage)).toBe(true);
    expect(claimInitiateCheckoutEvent("builder_pro:3900", claimed, storage)).toBe(false);
  });

  it("calls fbq InitiateCheckout without an event id and waits for the pixel stub", () => {
    const event = initiateEvent();
    const fbq = vi.fn();
    const ready = clock();
    trackInitiateCheckoutWhenReady(event, { fbq }, ready);
    expect(fbq).toHaveBeenCalledTimes(1);
    expect(fbq).toHaveBeenCalledWith("track", "InitiateCheckout", {
      value: 39,
      currency: "USD",
      content_name: "Builder Pro",
    });
    ready.fire();
    expect(fbq).toHaveBeenCalledTimes(1);

    const host: { fbq?: typeof fbq } = {};
    const waiting = clock();
    const late = vi.fn();
    trackInitiateCheckoutWhenReady(event, host, waiting);
    waiting.fire();
    expect(late).not.toHaveBeenCalled();
    host.fbq = late;
    waiting.fire();
    waiting.fire();
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith("track", "InitiateCheckout", {
      value: 39,
      currency: "USD",
      content_name: "Builder Pro",
    });

    const skipped = vi.fn();
    trackInitiateCheckoutWhenReady(
      { ...event, currency: "US" },
      { fbq: skipped },
      clock(),
    );
    expect(skipped).not.toHaveBeenCalled();
  });

  it("does not call fbq when checkout is in test mode", () => {
    const fbq = vi.fn();
    const event = initiateCheckoutEventFromProduct(checkoutSource({ stripeMode: "test" }));
    expect(event).toBeNull();
    if (event) trackInitiateCheckoutWhenReady(event, { fbq }, clock());
    expect(fbq).not.toHaveBeenCalled();
  });

  it("mounts the tracker from the checkout page through the live-mode helper", () => {
    const tracker = readFileSync(path.join(process.cwd(), "components/MetaInitiateCheckoutTracker.tsx"), "utf8");
    const page = readFileSync(path.join(process.cwd(), "app/checkout/[slug]/page.tsx"), "utf8");
    const pixel = readFileSync(path.join(process.cwd(), "lib/meta-pixel.ts"), "utf8");
    expect(tracker).toContain("useRef");
    expect(tracker).toContain("claimInitiateCheckoutEvent");
    expect(tracker).toContain("sessionStorage");
    expect(tracker).toContain("trackInitiateCheckoutWhenReady");
    expect(page).toContain("initiateCheckoutEventFromProduct");
    expect(page).toContain("stripeMode: snapshot.settings.stripeMode");
    expect(page).toContain("amountCents: product.priceCents");
    expect(page).toContain("currency: product.currency");
    expect(page).toContain("contentName: product.title");
    expect(page).toContain("<MetaInitiateCheckoutTracker");
    expect(page).toContain('mode={creds.mode}');
    const purchaseAt = pixel.indexOf("export function trackPurchaseWhenReady");
    const initiateAt = pixel.indexOf("export function trackInitiateCheckoutWhenReady");
    const readyAt = pixel.indexOf("export function trackWhenFbqReady");
    expect(readyAt).toBeGreaterThan(0);
    expect(purchaseAt).toBeGreaterThan(readyAt);
    expect(initiateAt).toBeGreaterThan(purchaseAt);
    expect(pixel.slice(purchaseAt, initiateAt)).toContain("trackWhenFbqReady");
    expect(pixel.slice(initiateAt)).toContain("trackWhenFbqReady");
    expect(pixel.slice(initiateAt)).toContain('"InitiateCheckout"');
  });
});

describe("Meta Conversions API Purchase", () => {
  it("hashes the trimmed lowercase email and builds the deduped Purchase payload", () => {
    expect(hashMetaEmail("  Buyer@Example.com ")).toBe(BUYER_EMAIL_HASH);
    const purchase = livePaidCheckout(paidWebhook(), 1_700_000_000);
    expect(purchase?.eventTime).toBe(1_700_000_000);
    const body = sampleBody();
    expect(body.data).toEqual([
      {
        event_name: "Purchase",
        event_time: 1_700_000_000,
        event_id: "cs_live_123",
        action_source: "website",
        event_source_url: "https://pay.sopmojo.com/checkout/builder_pro/complete?session_id=cs_live_123",
        user_data: { em: [BUYER_EMAIL_HASH] },
        custom_data: { value: 19.98, currency: "USD", content_name: "Builder Pro" },
      },
    ]);
    expect(capiEventSourceUrl("https://pay.sopmojo.com", "builder_pro", "cs_live_123")).toBe(
      "https://pay.sopmojo.com/checkout/builder_pro/complete?session_id=cs_live_123",
    );
  });

  it("no-ops without a token and skips test, unpaid, and non-purchase events", async () => {
    const quiet = stubFetch(204, "");
    const contentName = vi.fn(async () => "Builder Pro");
    expect(await reportStripePurchaseToMeta(paidWebhook(), { env: env(), fetchImpl: quiet.fetchImpl, contentName })).toBe(
      "skipped",
    );
    expect(livePaidCheckout(paidWebhook({ livemode: false }))).toBeNull();
    expect(livePaidCheckout(paidWebhook({ payment_status: "unpaid" }))).toBeNull();
    expect(livePaidCheckout(paidWebhook({ payment_status: "no_payment_required" }))).toBeNull();
    expect(livePaidCheckout(paidWebhook({ status: "open" }))).toBeNull();
    expect(livePaidCheckout(paidWebhook({ id: "" }))).toBeNull();
    expect(livePaidCheckout(paidWebhook({}, "charge.refunded"))).toBeNull();
    const withToken = env({ META_CAPI_ACCESS_TOKEN: "secret-token" });
    expect(
      await reportStripePurchaseToMeta(paidWebhook({ livemode: false }), {
        env: withToken,
        fetchImpl: quiet.fetchImpl,
        contentName,
      }),
    ).toBe("skipped");
    expect(await sendCapiPurchase({ env: env(), body: sampleBody(), fetchImpl: quiet.fetchImpl })).toBe("skipped");
    expect(quiet.calls).toEqual([]);
    expect(contentName).not.toHaveBeenCalled();
  });

  it("posts the same event id for a live paid session and survives a Conversions API failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sentFetch = stubFetch();
      const tokenEnv = env({
        META_CAPI_ACCESS_TOKEN: "secret-token",
        NEXT_PUBLIC_META_PIXEL_ID: "1730289554295120",
      });
      const sent = await reportStripePurchaseToMeta(paidWebhook(), {
        env: tokenEnv,
        fetchImpl: sentFetch.fetchImpl,
        contentName: async () => "Builder Pro",
        nowSeconds: 1_700_000_000,
      });
      expect(sent).toBe("sent");
      expect(sentFetch.calls).toHaveLength(1);
      const postedCall = sentFetch.calls[0];
      expect(postedCall?.url).toContain("https://graph.facebook.com/v23.0/1730289554295120/events?access_token=secret-token");
      const posted = JSON.parse(String(postedCall?.init?.body)) as CapiPurchaseBody;
      expect(posted.data[0]?.event_id).toBe("cs_live_123");
      expect(posted.data[0]?.custom_data).toEqual({ value: 19.98, currency: "USD", content_name: "Builder Pro" });
      expect(posted.data[0]?.user_data.em).toEqual([BUYER_EMAIL_HASH]);
      expect(posted.data[0]?.action_source).toBe("website");

      const delayed = await reportStripePurchaseToMeta(
        paidWebhook({}, "checkout.session.async_payment_succeeded"),
        { env: tokenEnv, fetchImpl: sentFetch.fetchImpl, contentName: async () => "Builder Pro", nowSeconds: 1_700_000_000 },
      );
      expect(delayed).toBe("sent");

      const failing = stubFetch(500, "nope");
      expect(await sendCapiPurchase({ env: tokenEnv, body: sampleBody(), fetchImpl: failing.fetchImpl })).toBe("failed");
      expect(warn).toHaveBeenCalledWith("meta capi purchase failed", 500);

      const hanging: typeof fetch = (input, init) => {
        void input;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("timeout");
            error.name = "TimeoutError";
            reject(error);
          });
        });
      };
      expect(await sendCapiPurchase({ env: tokenEnv, body: sampleBody(), fetchImpl: hanging, timeoutMs: 20 })).toBe(
        "failed",
      );
      expect(warn).toHaveBeenCalledWith("meta capi purchase failed", "TimeoutError");

      const fallbackFetch = stubFetch();
      const fallback = await reportStripePurchaseToMeta(paidWebhook(), {
        env: tokenEnv,
        fetchImpl: fallbackFetch.fetchImpl,
        contentName: async () => {
          throw new Error("catalog down");
        },
      });
      expect(fallback).toBe("sent");
      const fallbackBody = JSON.parse(String(fallbackFetch.calls[0]?.init?.body)) as CapiPurchaseBody;
      expect(fallbackBody.data[0]?.custom_data.content_name).toBe("builder_pro");
      expect(fallbackBody.data[0]?.event_source_url).toBe(
        "https://pay.sopmojo.com/checkout/builder_pro/complete?session_id=cs_live_123",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the Stripe webhook success path outside the Conversions API call", () => {
    const route = readFileSync(path.join(process.cwd(), "app/api/webhooks/stripe/route.ts"), "utf8");
    expect(route).toContain("if (!result.duplicate)");
    expect(route).toContain("reportStripePurchaseToMeta");
    expect(route).toContain("meta capi purchase failed");
    expect(route).toContain('NextResponse.json({ received: true, duplicate: result.duplicate, action: result.action })');
    expect(route).toContain("Fulfillment failed. Stripe will retry.");
    const reportAt = route.indexOf("reportStripePurchaseToMeta");
    const successAt = route.indexOf("received: true");
    const failureAt = route.indexOf("Fulfillment failed. Stripe will retry.");
    expect(reportAt).toBeGreaterThan(0);
    expect(successAt).toBeGreaterThan(reportAt);
    expect(failureAt).toBeGreaterThan(successAt);
  });
});
