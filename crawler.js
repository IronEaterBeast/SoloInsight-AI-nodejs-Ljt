const { chromium } = require('playwright');
const config = require('./config');

async function randomDelay(min = 2000, max = 5000) {
  const delay = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise((resolve) => setTimeout(resolve, delay));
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
    waitUntil: 'networkidle',
    timeout: 30000,
  });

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

async function crawlPostPage(page, url) {
  try {
    await page.goto(url, {
      waitUntil: 'networkidle',
      timeout: 30000,
    });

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
  crawlPostPage,
  randomDelay,
};
