// 只让可见页面响应网络变化，恢复时重新读取或核对结果，不重放业务写入。
const watch = require('./watch');
const progress = require('./progress');
let current;
let registered = false;
function change(event) {
  if (current) return current(event);
}
function stop(page) {
  if (current === page.networkHandler && current) {
    current = null;
    if (registered && wx.offNetworkStatusChange) {
      wx.offNetworkStatusChange(change);
      registered = false;
    }
  }
  page.networkHandler = null;
  clearTimeout(page.dutyRefresh);
  page.dutyRefresh = null;
  clearTimeout(page.retryTimer);
  page.retryTimer = null;
  progress.stop(page);
  watch.stop(page);
}
async function recover(page) {
  if (
    !current ||
    page.hidden ||
    page.disposed ||
    page.data.offline ||
    page.networkHandler !== current
  )
    return;
  if (page.data.busy || page.data.submitting || page.fetching || page.data.loading) {
    schedule(page, 1000);
    return;
  }
  if (!page.applyTasks) {
    await Promise.all([watch.poll(page), progress.poll(page), page.load()]);
    return;
  }
  await page.load();
}
function schedule(page, delay) {
  if (!page.networkHandler || page.hidden || page.disposed || page.data.offline || page.retryTimer)
    return;
  page.retryTimer = setTimeout(() => {
    page.retryTimer = null;
    recover(page);
  }, delay);
}
function retry(page, e) {
  if (e.code !== 'NETWORK_ERROR' && e.code !== 'SERVER_ERROR') return;
  page.retryDelay = Math.min((page.retryDelay || 1500) * 2, 30000);
  schedule(page, page.retryDelay);
}
function checkReopening(page, blocked) {
  clearTimeout(page.dutyRefresh);
  if (!blocked || !page.networkHandler) return;
  page.dutyRefresh = setTimeout(() => {
    page.dutyRefresh = null;
    if (
      !page.hidden &&
      !page.disposed &&
      !page.data.offline &&
      !page.data.loading &&
      !page.data.submitting &&
      !page.data.pending
    )
      page.load();
  }, 10000);
}
function synced(page) {
  clearTimeout(page.retryTimer);
  page.retryTimer = null;
  page.retryDelay = 0;
}
function start(page) {
  stop(page);
  page.hidden = false;
  page.disposed = false;
  page.setData({ offline: false });
  page.networkHandler = current = async ({ isConnected }) => {
    if (
      page.hidden ||
      page.disposed ||
      current !== page.networkHandler ||
      typeof isConnected !== 'boolean' ||
      page.data.offline === !isConnected
    )
      return;
    page.setData({ offline: !isConnected });
    synced(page);
    if (!isConnected) {
      watch.invalidate(page);
      page.progressRequest = null;
      return;
    }
    return recover(page);
  };
  if (!registered && wx.onNetworkStatusChange) {
    wx.onNetworkStatusChange(change);
    registered = true;
  }
  progress.start(page);
  watch.start(page, !page.applyTasks);
}
module.exports = { start, stop, retry, synced, checkReopening };
