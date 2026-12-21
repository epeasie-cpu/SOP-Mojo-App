import { createHash } from "node:crypto";
import { createCatalogStore } from "./catalog-store";
import { checkoutPath } from "./links";
import { majorCurrencyUnits, metaPixelId } from "./meta-pixel";
import { publicOrigin } from "./site";
import { emailFromObject, stripeObjectMetadata, type IncomingStripeEvent } from "./stripe-events";

export const META_CAPI_ACCESS_TOKEN_ENV = "META_CAPI_ACCESS_TOKEN";
export const META_GRAPH_VERSION = "v23.0";

const CAPI_TIMEOUT_MS = 2_000;
const CONTENT_NAME_TIMEOUT_MS = 800;
const PURCHASE_EVENT_TYPES = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);

export type CapiPurchaseEvent = {
  event_name: "Purchase";
  event_time: number;
  event_id: string;
  action_source: "website";
  event_source_url: string;
  user_data: { em: string[] };
  custom_data: { value: number; currency: string; content_name: string };
};

export type CapiPurchaseBody = { data: CapiPurchaseEvent[] };

export type LivePaidCheckout = {
  sessionId: string;
  amountTotalCents: number;
  currency: string;
  email: string;
  productId: string;
  eventTime: number;
};

/** Trimmed, lowercased SHA-256 hex, the value Meta expects in `user_data.em`. */
export function hashMetaEmail(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

/**
 * Live paid Checkout Sessions only. Test-mode webhooks have `livemode: false`
 * and are ignored, matching the browser pixel. `event_id` is the Checkout
 * Session id so Meta can dedupe it with the browser Purchase.
 */
export function livePaidCheckout(event: IncomingStripeEvent, nowSeconds = Math.floor(Date.now() / 1000)): LivePaidCheckout | null {
  if (!PURCHASE_EVENT_TYPES.has(event.type)) return null;
  const object = event.data?.object ?? {};
  if (object.livemode !== true) return null;
  if (String(object.payment_status ?? "") !== "paid") return null;
  if (typeof object.status === "string" && object.status !== "complete") return null;
  const sessionId = typeof object.id === "string" ? object.id.trim() : "";
  if (!sessionId.startsWith("cs_")) return null;
  const amountTotalCents = typeof object.amount_total === "number" ? object.amount_total : null;
  if (amountTotalCents === null || !Number.isFinite(amountTotalCents) || amountTotalCents < 0) return null;
  const currency = typeof object.currency === "string" ? object.currency.trim().toUpperCase() : "";
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  const metadata = stripeObjectMetadata(object);
  const email = emailFromObject(object, metadata);
  if (!email) return null;
  const productId = metadata.product_id?.trim() ?? "";
  const created = typeof object.created === "number" && Number.isFinite(object.created) ? Math.floor(object.created) : null;
  return {
    sessionId,
    amountTotalCents,
    currency,
    email,
    productId,
    eventTime: created ?? nowSeconds,
  };
}

export function capiPurchaseBody(purchase: LivePaidCheckout, input: { contentName: string; eventSourceUrl: string }): CapiPurchaseBody | null {
  const contentName = input.contentName.trim();
  if (!contentName) return null;
  let eventSourceUrl: URL;
  try {
    eventSourceUrl = new URL(input.eventSourceUrl);
  } catch {
    return null;
  }
  if (eventSourceUrl.protocol !== "https:" && eventSourceUrl.protocol !== "http:") return null;
  return {
    data: [
      {
        event_name: "Purchase",
        event_time: purchase.eventTime,
        event_id: purchase.sessionId,
        action_source: "website",
        event_source_url: eventSourceUrl.toString(),
        user_data: { em: [hashMetaEmail(purchase.email)] },
        custom_data: {
          value: majorCurrencyUnits(purchase.amountTotalCents),
          currency: purchase.currency,
          content_name: contentName,
        },
      },
    ],
  };
}

export function capiEventSourceUrl(origin: string, productId: string, sessionId: string): string {
  const base = origin.replace(/\/$/, "");
  if (!productId) return `${base}/?session_id=${encodeURIComponent(sessionId)}`;
  return `${base}${checkoutPath(productId)}/complete?session_id=${encodeURIComponent(sessionId)}`;
}

async function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = work.then(
    (value) => value,
    () => fallback,
  );
  try {
    return await Promise.race([
      bounded,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function catalogContentName(productId: string, env: NodeJS.ProcessEnv): Promise<string> {
  const fallback = productId || "SOP Mojo";
  if (!productId) return fallback;
  try {
    const snapshot = await createCatalogStore(env).read();
    const title = snapshot.products.find((item) => item.id === productId)?.title?.trim();
    return title || fallback;
  } catch {
    return fallback;
  }
}

export async function sendCapiPurchase(input: {
  env: NodeJS.ProcessEnv;
  body: CapiPurchaseBody | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<"sent" | "skipped" | "failed"> {
  const token = input.env[META_CAPI_ACCESS_TOKEN_ENV]?.trim() ?? "";
  if (!token || !input.body) return "skipped";
  const pixelId = metaPixelId(input.env);
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? CAPI_TIMEOUT_MS;
  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${pixelId}/events?access_token=${encodeURIComponent(token)}`;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      console.warn("meta capi purchase failed", response.status);
      return "failed";
    }
    return "sent";
  } catch (error) {
    console.warn("meta capi purchase failed", error instanceof Error ? error.name : "error");
    return "failed";
  }
}

/**
 * No-ops when `META_CAPI_ACCESS_TOKEN` is unset. Failures are logged and
 * returned; this function does not throw, so the Stripe webhook can still
 * answer 200 after entitlement and email fulfillment.
 */
export async function reportStripePurchaseToMeta(
  event: IncomingStripeEvent,
  deps: {
    env: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    contentName?: (productId: string) => Promise<string>;
    timeoutMs?: number;
    nowSeconds?: number;
  },
): Promise<"sent" | "skipped" | "failed"> {
  const token = deps.env[META_CAPI_ACCESS_TOKEN_ENV]?.trim() ?? "";
  if (!token) return "skipped";
  try {
    const purchase = livePaidCheckout(event, deps.nowSeconds);
    if (!purchase) return "skipped";
    const fallback = purchase.productId || "SOP Mojo";
    const loader = deps.contentName ?? ((productId: string) => catalogContentName(productId, deps.env));
    const contentName = (await withTimeout(loader(purchase.productId), CONTENT_NAME_TIMEOUT_MS, fallback)).trim() || fallback;
    const body = capiPurchaseBody(purchase, {
      contentName,
      eventSourceUrl: capiEventSourceUrl(publicOrigin(deps.env), purchase.productId, purchase.sessionId),
    });
    return await sendCapiPurchase({ env: deps.env, body, fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs });
  } catch (error) {
    console.warn("meta capi purchase failed", error instanceof Error ? error.name : "error");
    return "failed";
  }
}
