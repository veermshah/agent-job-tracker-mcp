"use client";

import { useEffect, useState } from "react";

type PushStatus = {
  configured: boolean;
  vapidPublicKey: string | null;
  enabled: boolean;
  subscriptions: number;
};

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export function PushAlertsToggle() {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [deviceSubscribed, setDeviceSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/push")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: PushStatus | null) => {
        if (active && data) setStatus(data);
      })
      .catch(() => undefined);
    if ("serviceWorker" in navigator && "PushManager" in window) {
      navigator.serviceWorker
        .getRegistration("/sw.js")
        .then((reg) => reg?.pushManager.getSubscription() ?? null)
        .then((sub) => {
          if (active) setDeviceSubscribed(sub !== null);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, []);

  async function toggle() {
    if (!status || busy) return;
    setBusy(true);
    setNote(null);
    try {
      // Only disable alerts when this device is already subscribed; otherwise subscribe this device.
      if (status.enabled && deviceSubscribed) {
        const res = await fetch("/api/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        });
        if (res.ok) setStatus((await res.json()) as PushStatus);
        return;
      }

      if (!status.configured || !status.vapidPublicKey) {
        setNote("Set VAPID keys in env");
        return;
      }
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        setNote("Push unsupported in browser");
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setNote("Notifications blocked");
        return;
      }

      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      const sub =
        existing ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(status.vapidPublicKey),
        }));
      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        setNote("Invalid subscription");
        return;
      }
      const res = await fetch("/api/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          subscription: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } },
        }),
      });
      if (res.ok) {
        setStatus((await res.json()) as PushStatus);
        setDeviceSubscribed(true);
      }
    } catch {
      setNote("Push setup failed");
    } finally {
      setBusy(false);
    }
  }

  if (!status) return null;
  const activeHere = status.enabled && deviceSubscribed;
  const label = activeHere ? "Alerts on" : status.enabled ? "Add this device" : "Alerts off";
  const title = !status.configured
    ? "Configure VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to enable push alerts"
    : activeHere
      ? `Push alerts enabled (${status.subscriptions} device${status.subscriptions === 1 ? "" : "s"})`
      : status.enabled
        ? "Subscribe this device to your active push alerts"
        : "Enable push alerts for new roles that fit your rules";

  return (
    <button
      type="button"
      className="theme-btn"
      onClick={toggle}
      disabled={busy}
      aria-pressed={activeHere}
      title={note ?? title}
    >
      {note ?? label}
    </button>
  );
}
