const readline = require('readline');
const {
  launchBrowser,
  closeBrowser,
  crawlListPage,
  crawlPostPage,
} = require('./crawler');

function input(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main() {
  let browser = null;

  try {
    console.log('==============================');
    console.log('采集模块验证脚本');
    console.log('==============================');
    console.log('请确保已完成以下操作：');
    console.log('1. 双击start_chrome.bat启动Chrome');
    console.log('2. 在Chrome中打开目标网站');
    console.log('3. 完成登录或Cloudflare验证');
    console.log('==============================');

    const listUrl = await input('请输入要测试的列表页URL：');

    const session = await launchBrowser();
    browser = session.browser;
    console.log('已连接到Chrome');

    console.log('开始采集列表页...');
    const urls = await crawlListPage(session.page, listUrl);
    console.log(`采集完成，共获取到 ${urls.length} 个链接`);
    console.log('前10个链接如下：');
    urls.slice(0, 10).forEach((url) => console.log(url));

    const shouldTestPost = await input('是否测试采集第一个帖子内容？(y/n)：');
    if (shouldTestPost.toLowerCase() === 'y' && urls.length > 0) {
      const firstUrl = urls[0];
      console.log(`正在采集：${firstUrl}`);
      const post = await crawlPostPage(session.page, firstUrl);
      console.log(`标题：${post.title}`);
      console.log('正文前500字符：');
      console.log((post.rawHtml || '').slice(0, 500));
    }

    console.log('验证完成');
  } catch (err) {
    console.error('验证失败：', err.message);
    console.error(err.stack);
  } finally {
    if (browser) {
      await closeBrowser(browser);
    }
  }
}

main();
