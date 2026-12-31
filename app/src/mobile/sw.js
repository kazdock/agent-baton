// Notifications only. No fetch interception, offline cache or saved conversations.
self.addEventListener("push", (event) => {
  const { message, badge } = event.data.json();
  const jobs = [
    self.registration.showNotification("Agent Baton", {
      body: message,
      tag: "baton-progress",
      icon: "/icon.png",
    }),
  ];
  if (Number.isInteger(badge) && navigator.setAppBadge) {
    jobs.push(navigator.setAppBadge(badge).catch(() => {}));
  }
  event.waitUntil(Promise.all(jobs));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const page = clients.find((c) => new URL(c.url).origin === self.location.origin);
      if (page) {
        await page.focus();
        page.postMessage({ type: "refresh" });
      } else {
        await self.clients.openWindow("/");
      }
    })(),
  );
});
