"use client";

import { useEffect, useRef } from "react";
import { claimPurchaseEvent, trackPurchaseWhenReady, type PurchaseEvent } from "@/lib/meta-pixel";

export function MetaPurchaseTracker({ event }: { event: PurchaseEvent }) {
  const { value, currency, content_name: contentName, eventID } = event;
  const claimedSessionId = useRef<string | null>(null);

  useEffect(() => {
    const purchase: PurchaseEvent = { value, currency, content_name: contentName, eventID };
    if (!claimPurchaseEvent(eventID, claimedSessionId, window.sessionStorage)) return;
    trackPurchaseWhenReady(purchase, window, window);
  }, [contentName, currency, eventID, value]);

  return null;
}
