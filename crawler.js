const { chromium } = require('playwright');
const config = require('./config');

async function randomDelay(min = 2000, max = 5000) {
  const delay = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise((resolve) => setTimeout(resolve, delay));
}

async function waitForStableLinkCount(page, {
  timeoutMs = 12000,
  intervalMs = 500,
  stableIntervals = 3,
} = {}) {
  const startedAt = Date.now();
  let lastCount = -1;
  let stableCount = 0;

  while (Date.now() - startedAt < timeoutMs) {
    const count = await page.locator('a[href]').count().catch(() => 0);
    if (count > 0 && count === lastCount) {
      stableCount += 1;
      if (stableCount >= stableIntervals) {
        return count;
      }
    } else {
      stableCount = 0;
      lastCount = count;
    }

    await page.waitForTimeout(intervalMs);
  }

  return lastCount;
}

async function waitForStableBodyText(page, {
  timeoutMs = 10000,
  intervalMs = 500,
  stableIntervals = 3,
} = {}) {
  const startedAt = Date.now();
  let lastLength = -1;
  let stableCount = 0;

  while (Date.now() - startedAt < timeoutMs) {
    const length = await page.evaluate(() => document.body?.innerText?.length || 0).catch(() => 0);
    if (length > 0 && length === lastLength) {
      stableCount += 1;
      if (stableCount >= stableIntervals) {
        return length;
      }
    } else {
      stableCount = 0;
      lastLength = length;
    }

    await page.waitForTimeout(intervalMs);
  }

  return lastLength;
}

async function launchBrowser(chromeDebugUrl = config.CHROME_DEBUG_URL) {
  try {
    const browser = await chromium.connectOverCDP(chromeDebugUrl);
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.newPage();

    return {
      browser,
      context,
      page,
    };
  } catch (err) {
    console.warn('[采集] 未连接到调试模式Chrome，将按config.js启动Playwright浏览器');
  }

  const browser = await chromium.launch({
    headless: config.PLAYWRIGHT_HEADLESS,
  });
  const context = await browser.newContext();
  const page = await context.newPage();

  return {
    browser,
    context,
    page,
  };
}

async function closeBrowser(browser) {
  await browser.close();
}

async function crawlListPage(page, url) {
  await page.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: 30000,
  });

  await page.waitForSelector('a[href]', { timeout: 10000 }).catch(() => null);
  await waitForStableLinkCount(page);

  const hrefs = await page.$$eval('a[href]', (links) => links.map((link) => link.getAttribute('href')));
  const uniqueUrls = new Set();

  for (const href of hrefs) {
    try {
      uniqueUrls.add(new URL(href, url).href);
    } catch (err) {
      // Ignore invalid href values such as javascript:void(0).
    }
  }

  await randomDelay();
  return Array.from(uniqueUrls);
}

async function findNextPageUrl(page, currentUrl) {
  const href = await page.evaluate(() => {
    const relNext = document.querySelector('a[rel="next"], link[rel="next"]');
    if (relNext?.getAttribute('href')) {
      return relNext.getAttribute('href');
    }

    const candidates = Array.from(document.querySelectorAll('a[href]'));
    const nextLink = candidates.find((link) => {
      const text = (link.textContent || '').trim().toLowerCase();
      const aria = (link.getAttribute('aria-label') || '').trim().toLowerCase();
      return [
        '下一页',
        '下页',
        'next',
        'older',
        '>',
        '›',
        '»',
      ].some((keyword) => text === keyword || aria.includes(keyword));
    });

    return nextLink?.getAttribute('href') || null;
  });

  if (!href) return null;

  try {
    return new URL(href, currentUrl).href;
  } catch (err) {
    return null;
  }
}

async function crawlListPages(page, startUrl, maxPages = 3, onPage) {
  const safeMaxPages = Math.max(0, Number(maxPages) || 0);
  const uniqueUrls = new Set();
  const visitedPages = new Set();
  let currentUrl = startUrl;
  let crawledPages = 0;

  while (currentUrl && crawledPages < safeMaxPages && !visitedPages.has(currentUrl)) {
    visitedPages.add(currentUrl);
    crawledPages += 1;
    await onPage?.(crawledPages, currentUrl);

    const urls = await crawlListPage(page, currentUrl);
    urls.forEach((url) => uniqueUrls.add(url));

    if (crawledPages >= safeMaxPages) break;
    currentUrl = await findNextPageUrl(page, currentUrl);
  }

  return {
    urls: Array.from(uniqueUrls),
    crawledPages,
  };
}

async function crawlPostPage(page, url) {
  try {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 20000,
    });

    await page.waitForSelector('body', { timeout: 10000 }).catch(() => null);
    await waitForStableBodyText(page);

    const title = await page.title();
    const rawHtml = await page.$eval('body', (el) => el.innerHTML);
    await randomDelay();

    return {
      title,
      rawHtml,
      rawContent: rawHtml,
    };
  } catch (err) {
    console.error('[采集] 帖子采集失败:', err);
    await randomDelay();
    return {
      title: '',
      rawHtml: '',
      rawContent: '',
    };
  }
}

module.exports = {
  launchBrowser,
  closeBrowser,
  crawlListPage,
  crawlListPages,
  crawlPostPage,
  randomDelay,
  waitForStableLinkCount,
  waitForStableBodyText,
};
