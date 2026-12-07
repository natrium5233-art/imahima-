// 新しい sw.js を即座に有効化する
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = { title: '✨ 今HIMA❓', body: '新しい通知があります', url: '/' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch (e) {
    if (event.data) data.body = event.data.text();
  }

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // アプリ画面が開かれて見えている（またはフォーカスされている）状態なら通知を出さない
      const isAppVisible = windowClients.some(
        (client) =>
          client.url.startsWith(self.location.origin) &&
          (client.visibilityState === 'visible' || client.focused)
      );
      if (isAppVisible) return;

      return self.registration.showNotification(data.title, {
        body: data.body,
        data: { url: data.url || '/' },
        vibrate: [200, 100, 200]
      });
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
