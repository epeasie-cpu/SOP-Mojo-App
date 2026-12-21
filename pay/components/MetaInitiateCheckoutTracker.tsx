"use client";

import { useEffect, useRef } from "react";
import {
  claimInitiateCheckoutEvent,
  trackInitiateCheckoutWhenReady,
  type InitiateCheckoutEvent,
} from "@/lib/meta-pixel";

export function MetaInitiateCheckoutTracker({ event }: { event: InitiateCheckoutEvent }) {
  const { value, currency, content_name: contentName, dedupeKey } = event;
  const claimedKey = useRef<string | null>(null);

  useEffect(() => {
    const checkout: InitiateCheckoutEvent = { value, currency, content_name: contentName, dedupeKey };
    if (!claimInitiateCheckoutEvent(dedupeKey, claimedKey, window.sessionStorage)) return;
    trackInitiateCheckoutWhenReady(checkout, window, window);
  }, [contentName, currency, dedupeKey, value]);

  return null;
}
