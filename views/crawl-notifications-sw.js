self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const id = event.notification.data?.powerId;
    if (event.action === 'cancel' && id) {
      try {
        const response = await fetch(`/api/crawl/completion/${encodeURIComponent(id)}/cancel`, {
          method: 'POST', headers: { 'X-Crawl-Power': 'local' },
        });
        if (response.ok) {
          const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          for (const window of windows) window.postMessage({ type: 'crawl-power-changed' });
          return;
        }
        if (response.status === 409) {
          await self.registration.showNotification('取消未生效', { body: '电源倒计时已结束或已取消。', requireInteraction: true });
          return;
        }
        throw new Error(`HTTP ${response.status}`);
      } catch {
        await self.registration.showNotification('未能取消电源动作', { body: '无法联系本机服务，请打开采集管理检查倒计时。', requireInteraction: true });
      }
    }
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const target = new URL('/#manage', self.location.origin).href;
    const page = windows.find((client) => new URL(client.url).pathname === '/');
    if (page) {
      page.postMessage({ type: 'open-crawl-management' });
      await page.focus();
    } else {
      await self.clients.openWindow(target);
    }
  })());
});
