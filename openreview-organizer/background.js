// 点击工具栏图标：打开 OpenReview 通知页
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: 'https://openreview.net/notifications' });
});
